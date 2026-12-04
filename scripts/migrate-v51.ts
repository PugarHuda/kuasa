/**
 * Production moves from kuasa-cover v5 to v5.1 (the claimant side cannot object, no automatic approval once
 * a dispute spent its moves, proof-of-reserves anchor): deploys the v5.1 module and one instance per insurer
 * with the same settings, and points state.json at them. The v5 instances stay readable (state.coverV5,
 * market[].coverV5), as the v3 ones do. Then: certificate-contract.ts (a certificate v2 per new cover) and
 * market-contract.ts (a new market instance whose allowed module is v5.1; the insurers leave market v7).
 * Writes scripts/lib/v51-migration.json, applied by the hosted service to its own state at start-up.
 *   tsx migrate-v51.ts            then the two scripts above, then tsx migrate-v51.ts --record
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

if (!st.coverV51ModuleRef) {
  const source = new Uint8Array(readFileSync(new URL('../contracts/kuasa-cover/concordium-out/module.wasm.v1', import.meta.url)));
  const r = await submit(grpc, Transaction.deployModule({ source }) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  st.coverV51ModuleRef = String(s.moduleDeployed?.contents ?? '');
  if (!st.coverV51ModuleRef) throw new Error(`deploy failed: ${JSON.stringify(s, bigintJson)}`);
  save();
  console.log('kuasa-cover v5.1 module', st.coverV51ModuleRef, link(r.hash));
}

async function instance(profile: string) {
  const operator = acct(profile, 1);
  const pool = acct(profile, 0);
  // InitParams as v3: operator, registry, auto_pay_limit 10 EUDemo, objection window 2 min, base objection bond 1 CCD, pool
  const init = new Uint8Array([...operator.address.decodedAddress, ...new Uint8Array(new BigUint64Array([BigInt(st.registry), 0n, 10_000_000n, 120_000n, 1_000_000n]).buffer), ...pool.address.decodedAddress]);
  const r = await submit(grpc, Transaction.initContract({
    amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(st.coverV51ModuleRef),
    initName: sdk.ContractName.fromString('kuasa_cover'), param: sdk.Parameter.fromBuffer(ab(init)),
  }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
  console.log(`kuasa-cover v5.1 for ${profile}`, `<${s.contractInitialized.address.index},0>`, link(r.hash));
  return { index: String(s.contractInitialized.address.index), tx: r.hash };
}

if (!st.coverV5) {
  const kc = await instance('insurer');
  const re = await instance('insurer2');
  st.coverV5 = st.cover;
  st.coverV5ModuleRef = st.coverModuleRef;
  st.cover = kc.index;
  st.coverModuleRef = st.coverV51ModuleRef;
  st.market = st.market.map((m: { cover: string }) => ({ ...m, coverV5: m.cover, cover: re.index }));
  st.marketContractV7 = st.marketContract;
  delete st.marketContract; // same market module, a new instance that allows the v5.1 module
  st.v51Migration = { kc, re, at: new Date().toISOString() };
  save();
}
console.log('next: tsx certificate-contract.ts && tsx market-contract.ts, then tsx migrate-v51.ts --record');
if (process.argv.includes('--record')) {
  const out = { cover: st.cover, coverV5: st.coverV5, coverModuleRef: st.coverModuleRef, coverV5ModuleRef: st.coverV5ModuleRef, reCover: st.market[0].cover, reCoverV5: st.market[0].coverV5, marketContract: st.marketContract, marketContractV7: st.marketContractV7, certificates: st.certificates, txs: st.v51Migration };
  writeFileSync(new URL('./lib/v51-migration.json', import.meta.url), JSON.stringify(out, null, 2));
  console.log('wrote scripts/lib/v51-migration.json', out);
}
process.exit(0);
