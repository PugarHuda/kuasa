/**
 * Production moves from kuasa-cover v5.1 to v6 (claims without the operator, docs/V6.md): shops record receipts on
 * kuasa-registry v2 <13287,0> (receipts kept in state, deployed by v6-preview.ts), and each insurer gets a kuasa-cover
 * v6 instance reading it, with the same settings as before, the shop's recorder listed as a merchant whose receipts
 * count, and a keeper bounty. The v5.1 books stay readable (state.coverV51, market[].coverV51) as v5 and v3 do; the
 * v1 registry stays readable as state.registryV1 (receipts and mandates issued before). Mandates are reissued on
 * registry v2 by their owners (try.ts and demo-upkeep.ts do it for the hosted agents when theirs is not found).
 * Then: certificate-contract.ts (a certificate per new cover) and market-contract.ts (a market instance whose
 * allowed module is v6; the insurers leave the v5.1 market). Writes scripts/lib/v6-migration.json, applied by the
 * hosted service to its own state at start-up.
 *   tsx migrate-v6.ts   then the two scripts above, then tsx migrate-v6.ts --record
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, KuasaCover, submit } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const preview = JSON.parse(readFileSync(new URL('./lib/v6-preview.json', import.meta.url), 'utf8')) as { registryModuleRef: string; coverModuleRef: string; registryV2: string };
const REGISTRY_V2 = preview.registryV2.replace(/[<>]|,0/g, '');
const grpc = connect();
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const u64 = (v: bigint) => [...new Uint8Array(new BigUint64Array([v]).buffer)];
const deployer = acct('merchant', 1);
const shopRecorder = acct('merchant', 1).address.address; // the account the shop's guard (and its facilitator) records receipts with
const BOUNTY = 100_000n; // 0.1 CCD per approved parametric claim to whoever filed it
const FUND = 5_000_000n; // 5 CCD in each pool to start (anyone can add)
const txs = (st.v6Migration ??= {}) as Record<string, any>;

// resumable: every step is saved as it lands (a node error mid-way must not leave an orphan instance behind)
async function instance(profile: string, key: 'kc' | 're') {
  const operator = acct(profile, 1), pool = acct(profile, 0);
  const t = (txs[key] ??= {}) as Record<string, string>;
  if (!t.index) {
    // InitParams as v5.1: operator, registry (v2 now), auto_pay_limit 10 EUDemo, objection window 2 min, base objection bond 1 CCD, pool
    const init = new Uint8Array([...operator.address.decodedAddress, ...u64(BigInt(REGISTRY_V2)), ...u64(0n), ...u64(10_000_000n), ...u64(120_000n), ...u64(1_000_000n), ...pool.address.decodedAddress]);
    const r = await submit(grpc, Transaction.initContract({
      amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(preview.coverModuleRef),
      initName: sdk.ContractName.fromString('kuasa_cover'), param: sdk.Parameter.fromBuffer(ab(init)),
    }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
    const s = r.summary.summary as any;
    if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
    Object.assign(t, { index: String(s.contractInitialized.address.index), tx: r.hash }); save();
    console.log(`kuasa-cover v6 for ${profile}`, `<${t.index},0>`, link(r.hash));
  }
  const book = new KuasaCover(grpc, BigInt(t.index));
  if (!t.setMerchant) { t.setMerchant = (await book.setMerchant(shopRecorder, true, operator)).hash; save(); console.log(`  the shop's recorder ${shopRecorder.slice(0, 8)}… listed: its receipts count`, link(t.setMerchant)); }
  if (!t.setBounty) { t.setBounty = (await book.setBounty(BOUNTY, operator)).hash; save(); console.log(`  keeper bounty ${Number(BOUNTY) / 1e6} CCD per approved parametric claim`, link(t.setBounty)); }
  if (!t.fundBounty) { t.fundBounty = (await book.fundBounty(FUND, operator)).hash; save(); console.log(`  bounty pool funded with ${Number(FUND) / 1e6} CCD by the insurer`, link(t.fundBounty)); }
  return t;
}

if (!st.coverV51) {
  await instance('insurer', 'kc');
  await instance('insurer2', 're');
  st.coverV51 = st.cover;
  st.coverV51ModuleRef = st.coverModuleRef;
  st.cover = txs.kc.index;
  st.coverModuleRef = preview.coverModuleRef;
  st.market = st.market.map((m: { cover: string }) => ({ ...m, coverV51: m.cover, cover: txs.re.index }));
  st.registryV1 = st.registry;
  st.registry = REGISTRY_V2;
  st.registryModuleRef = preview.registryModuleRef;
  st.marketContractV8 = st.marketContract;
  delete st.marketContract; // same market module, a new instance that allows the v6 module
  txs.at = new Date().toISOString();
  save();
}
console.log('next: tsx certificate-contract.ts && tsx market-contract.ts, then tsx migrate-v6.ts --record');
if (process.argv.includes('--record')) {
  const out = { registry: st.registry, registryV1: st.registryV1, cover: st.cover, coverV51: st.coverV51, coverModuleRef: st.coverModuleRef, coverV51ModuleRef: st.coverV51ModuleRef, reCover: st.market[0].cover, reCoverV51: st.market[0].coverV51, marketContract: st.marketContract, marketContractV8: st.marketContractV8, certificates: st.certificates, txs };
  writeFileSync(new URL('./lib/v6-migration.json', import.meta.url), JSON.stringify(out, null, 2));
  console.log('wrote scripts/lib/v6-migration.json', out);
}
process.exit(0);
