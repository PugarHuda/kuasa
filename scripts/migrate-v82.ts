/**
 * Production moves from kuasa-cover v8.1 to v8.2 (docs/V8.md): an operator that objected may still approve a countered
 * claim (only rejecting is barred). Same settings; the v8.1 books stay readable (state.coverV81).
 * Then: certificate-contract.ts and market-contract.ts (a market allowing the v8.2 module; the insurers leave <13319,0>).
 * Writes scripts/lib/v82-migration.json, applied by the hosted service at start-up.
 *   tsx migrate-v82.ts   then the two scripts above, then tsx migrate-v82.ts --record
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, KuasaCover, submit } from '@kuasa/chain';
import { ed25519Public } from '@kuasa/merchant';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const preview = { moduleRef: '', oracle: (JSON.parse(readFileSync(new URL('./lib/v7-preview.json', import.meta.url), 'utf8')) as { oracle: string }).oracle };
const recorderKey = (JSON.parse(readFileSync(new URL('../.kuasa/accounts/merchant.json', import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === 1)!.key;
const grpc = connect();
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const u64 = (v: bigint) => [...new Uint8Array(new BigUint64Array([v]).buffer)];
const deployer = acct('merchant', 0);
const shopRecorder = acct('merchant', 1).address.address;
const BOUNTY = 100_000n, FUND = 5_000_000n;
// a vote takes 10 minutes to commit and 10 to reveal on testnet (days in production); 20% of the reserves must vote
const VOTE = { commitMs: 600_000, revealMs: 600_000, quorumBps: 2_000 };
const txs = (st.v82Migration ??= {}) as Record<string, any>;
if (!txs.moduleRef) {
  const source = new Uint8Array(readFileSync(new URL('../contracts/kuasa-cover-v8/concordium-out/module.wasm.v1', import.meta.url)));
  const r = await submit(grpc, Transaction.deployModule({ source }) as Transaction.Builder, deployer);
  txs.moduleRef = String((r.summary.summary as any).moduleDeployed?.contents ?? '');
  if (!txs.moduleRef) throw new Error(`deploy failed: ${JSON.stringify(r.summary.summary, bigintJson)}`);
  txs.moduleTx = r.hash; save();
  console.log('kuasa-cover v8.2 module', txs.moduleRef, link(r.hash));
}
preview.moduleRef = txs.moduleRef;

async function instance(profile: string, key: 'kc' | 're') {
  const operator = acct(profile, 1), pool = acct(profile, 0);
  const t = (txs[key] ??= {}) as Record<string, string>;
  if (!t.index) {
    const init = new Uint8Array([...operator.address.decodedAddress, ...u64(BigInt(st.registry)), ...u64(0n), ...u64(10_000_000n), ...u64(120_000n), ...u64(1_000_000n), ...pool.address.decodedAddress]);
    const r = await submit(grpc, Transaction.initContract({ amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(preview.moduleRef), initName: sdk.ContractName.fromString('kuasa_cover'), param: sdk.Parameter.fromBuffer(ab(init)) }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
    const s = r.summary.summary as any;
    if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
    Object.assign(t, { index: String(s.contractInitialized.address.index), tx: r.hash }); save();
    console.log(`kuasa-cover v8.2 for ${profile}`, `<${t.index},0>`, link(r.hash));
  }
  const book = new KuasaCover(grpc, BigInt(t.index));
  const once = async (k: string, what: string, f: () => Promise<{ hash: string }>) => { if (!t[k]) { t[k] = (await f()).hash; save(); console.log(`  ${what}`, link(t[k])); } };
  await once('setMerchant', `the shop's recorder ${shopRecorder.slice(0, 8)}… listed: its receipts count`, () => book.setMerchant(shopRecorder, true, operator));
  await once('setBounty', `keeper bounty ${Number(BOUNTY) / 1e6} CCD`, () => book.setBounty(BOUNTY, operator));
  await once('fundBounty', `bounty pool funded with ${Number(FUND) / 1e6} CCD`, () => book.fundBounty(FUND, operator));
  await once('setOracle', `settlement oracle ${preview.oracle.slice(0, 8)}… listed`, () => book.setOracle(preview.oracle, true, operator));
  await once('setMerchantKey', `the recorder's Ed25519 key listed: it signs carts and deliveries`, () => book.setMerchantKey(shopRecorder, ed25519Public(recorderKey), operator));
  await once('setVoteRules', `vote rules: ${VOTE.commitMs / 60_000} min commit, ${VOTE.revealMs / 60_000} min reveal, quorum ${VOTE.quorumBps / 100}%`, () => book.setVoteRules(VOTE.commitMs, VOTE.revealMs, VOTE.quorumBps, operator));
  return t;
}

if (!st.coverV81) {
  await instance('insurer', 'kc');
  await instance('insurer2', 're');
  st.coverV81 = st.cover;
  st.coverV81ModuleRef = st.coverModuleRef;
  st.cover = txs.kc.index;
  st.coverModuleRef = preview.moduleRef;
  st.market = st.market.map((m: { cover: string }) => ({ ...m, coverV81: m.cover, cover: txs.re.index }));
  st.marketContractV12 = st.marketContract;
  delete st.marketContract; // same market module, a new instance that allows the v8.2 module
  txs.at = new Date().toISOString();
  save();
}
console.log('next: tsx certificate-contract.ts && tsx market-contract.ts, then tsx migrate-v82.ts --record');
if (process.argv.includes('--record')) {
  const out = { cover: st.cover, coverV81: st.coverV81, coverModuleRef: st.coverModuleRef, coverV81ModuleRef: st.coverV81ModuleRef, reCover: st.market[0].cover, reCoverV81: st.market[0].coverV81, marketContract: st.marketContract, marketContractV12: st.marketContractV12, certificates: st.certificates, oracle: preview.oracle, txs };
  writeFileSync(new URL('./lib/v82-migration.json', import.meta.url), JSON.stringify(out, null, 2));
  console.log('wrote scripts/lib/v82-migration.json', out);
}
process.exit(0);
