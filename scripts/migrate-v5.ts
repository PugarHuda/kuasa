/**
 * Production moves from kuasa-cover v3 to v5 (escalating disputes; v4's objection rules and the
 * no-re-assess fix): deploys the v5 module and one instance per insurer (Kuasa Cover, Kuasa Re) with the
 * v3 settings, and points state.json at them. The old instances stay readable (state.coverV3,
 * market[].coverV3): their live policies keep paying, the insurers read their history for experience rating.
 * Then: certificate-contract.ts (certificate v2 per new cover), market-contract.ts (market v7 for the v5 module).
 * Writes scripts/lib/v5-migration.json, which the hosted service applies to its own state at start-up.
 *   tsx migrate-v5.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, submit } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const deployer = acct('merchant', 1);

if (!st.coverV5ModuleRef) {
  const source = new Uint8Array(readFileSync(new URL('../contracts/kuasa-cover/concordium-out/module.wasm.v1', import.meta.url)));
  const r = await submit(grpc, Transaction.deployModule({ source }) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  st.coverV5ModuleRef = String(s.moduleDeployed?.contents ?? '');
  if (!st.coverV5ModuleRef) throw new Error(`deploy failed: ${JSON.stringify(s, bigintJson)}`);
  save();
  console.log('kuasa-cover v5 module', st.coverV5ModuleRef, link(r.hash));
}

async function instance(profile: string) {
  const operator = acct(profile, 1);
  const pool = acct(profile, 0);
  // InitParams as v3: operator, registry, auto_pay_limit 10 EUDemo, objection window 2 min, base objection bond 1 CCD, pool
  const init = new Uint8Array([...operator.address.decodedAddress, ...new Uint8Array(new BigUint64Array([BigInt(st.registry), 0n, 10_000_000n, 120_000n, 1_000_000n]).buffer), ...pool.address.decodedAddress]);
  const r = await submit(grpc, Transaction.initContract({
    amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(st.coverV5ModuleRef),
    initName: sdk.ContractName.fromString('kuasa_cover'), param: sdk.Parameter.fromBuffer(ab(init)),
  }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
  console.log(`kuasa-cover v5 for ${profile}`, `<${s.contractInitialized.address.index},0>`, link(r.hash));
  return { index: String(s.contractInitialized.address.index), tx: r.hash };
}

if (!st.coverV3) {
  const kc = await instance('insurer');
  const re = await instance('insurer2');
  st.coverV3 = st.cover;
  st.coverV3ModuleRef = st.coverModuleRef;
  st.cover = kc.index;
  st.coverModuleRef = st.coverV5ModuleRef;
  st.market = st.market.map((m: { cover: string }) => ({ ...m, coverV3: m.cover, cover: re.index }));
  // the market and certificates follow: market-contract.ts registers on a new v7, certificate-contract.ts adds v2s
  st.marketContractV6 = st.marketContract;
  delete st.marketContract;
  delete st.marketModuleRef;
  delete st.certificateModuleRef;
  st.v5Migration = { kc, re, at: new Date().toISOString() };
  save();
}
console.log('next: tsx certificate-contract.ts && tsx market-contract.ts, then tsx migrate-v5.ts --record');
if (process.argv.includes('--record')) {
  const out = { cover: st.cover, coverV3: st.coverV3, coverModuleRef: st.coverModuleRef, coverV3ModuleRef: st.coverV3ModuleRef, reCover: st.market[0].cover, reCoverV3: st.market[0].coverV3, marketContract: st.marketContract, marketContractV6: st.marketContractV6, marketModuleRef: st.marketModuleRef, certificates: st.certificates, certificateModuleRef: st.certificateModuleRef, txs: st.v5Migration };
  writeFileSync(new URL('./lib/v5-migration.json', import.meta.url), JSON.stringify(out, null, 2));
  console.log('wrote scripts/lib/v5-migration.json', out);
}
process.exit(0);
