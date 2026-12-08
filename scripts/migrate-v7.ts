/**
 * Production moves from kuasa-cover v6 to v7 (oracle-filed claims and a vote of the capital, docs/V7.md). Each insurer
 * gets a kuasa-cover v7 instance (module deployed by v7-preview.ts) with the v6 settings, the shop's recorder listed,
 * a keeper bounty, the settlement oracle listed (carol #0: neither the shop, nor an insurer, nor a policy holder) and
 * vote rules. The v6 books stay readable (state.coverV6, market[].coverV6) as v5.1 does. Registry v2 is unchanged.
 * Then: certificate-contract.ts and market-contract.ts (a market allowing the v7 module; the insurers leave <13303,0>).
 * Writes scripts/lib/v7-migration.json, applied by the hosted service to its own state at start-up.
 *   tsx migrate-v7.ts   then the two scripts above, then tsx migrate-v7.ts --record
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, KuasaCover, submit } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const preview = JSON.parse(readFileSync(new URL('./lib/v7-preview.json', import.meta.url), 'utf8')) as { moduleRef: string; oracle: string };
const grpc = connect();
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const u64 = (v: bigint) => [...new Uint8Array(new BigUint64Array([v]).buffer)];
const deployer = acct('merchant', 0);
const shopRecorder = acct('merchant', 1).address.address;
const BOUNTY = 100_000n, FUND = 5_000_000n;
// a vote takes 10 minutes to commit and 10 to reveal on testnet (days in production); 20% of the reserves must vote
const VOTE = { commitMs: 600_000, revealMs: 600_000, quorumBps: 2_000 };
const txs = (st.v7Migration ??= {}) as Record<string, any>;

async function instance(profile: string, key: 'kc' | 're') {
  const operator = acct(profile, 1), pool = acct(profile, 0);
  const t = (txs[key] ??= {}) as Record<string, string>;
  if (!t.index) {
    const init = new Uint8Array([...operator.address.decodedAddress, ...u64(BigInt(st.registry)), ...u64(0n), ...u64(10_000_000n), ...u64(120_000n), ...u64(1_000_000n), ...pool.address.decodedAddress]);
    const r = await submit(grpc, Transaction.initContract({ amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(preview.moduleRef), initName: sdk.ContractName.fromString('kuasa_cover'), param: sdk.Parameter.fromBuffer(ab(init)) }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
    const s = r.summary.summary as any;
    if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
    Object.assign(t, { index: String(s.contractInitialized.address.index), tx: r.hash }); save();
    console.log(`kuasa-cover v7 for ${profile}`, `<${t.index},0>`, link(r.hash));
  }
  const book = new KuasaCover(grpc, BigInt(t.index));
  const once = async (k: string, what: string, f: () => Promise<{ hash: string }>) => { if (!t[k]) { t[k] = (await f()).hash; save(); console.log(`  ${what}`, link(t[k])); } };
  await once('setMerchant', `the shop's recorder ${shopRecorder.slice(0, 8)}… listed: its receipts count`, () => book.setMerchant(shopRecorder, true, operator));
  await once('setBounty', `keeper bounty ${Number(BOUNTY) / 1e6} CCD`, () => book.setBounty(BOUNTY, operator));
  await once('fundBounty', `bounty pool funded with ${Number(FUND) / 1e6} CCD`, () => book.fundBounty(FUND, operator));
  await once('setOracle', `settlement oracle ${preview.oracle.slice(0, 8)}… listed`, () => book.setOracle(preview.oracle, true, operator));
  await once('setVoteRules', `vote rules: ${VOTE.commitMs / 60_000} min commit, ${VOTE.revealMs / 60_000} min reveal, quorum ${VOTE.quorumBps / 100}%`, () => book.setVoteRules(VOTE.commitMs, VOTE.revealMs, VOTE.quorumBps, operator));
  return t;
}

if (!st.coverV6) {
  await instance('insurer', 'kc');
  await instance('insurer2', 're');
  st.coverV6 = st.cover;
  st.coverV6ModuleRef = st.coverModuleRef;
  st.cover = txs.kc.index;
  st.coverModuleRef = preview.moduleRef;
  st.market = st.market.map((m: { cover: string }) => ({ ...m, coverV6: m.cover, cover: txs.re.index }));
  st.marketContractV9 = st.marketContract;
  delete st.marketContract; // same market module, a new instance that allows the v7 module
  txs.at = new Date().toISOString();
  save();
}
console.log('next: tsx certificate-contract.ts && tsx market-contract.ts, then tsx migrate-v7.ts --record');
if (process.argv.includes('--record')) {
  const out = { cover: st.cover, coverV6: st.coverV6, coverModuleRef: st.coverModuleRef, coverV6ModuleRef: st.coverV6ModuleRef, reCover: st.market[0].cover, reCoverV6: st.market[0].coverV6, marketContract: st.marketContract, marketContractV9: st.marketContractV9, certificates: st.certificates, oracle: preview.oracle, txs };
  writeFileSync(new URL('./lib/v7-migration.json', import.meta.url), JSON.stringify(out, null, 2));
  console.log('wrote scripts/lib/v7-migration.json', out);
}
process.exit(0);
