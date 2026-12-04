/**
 * kuasa-cover v4 on testnet, next to the live v3 (nothing that runs today is switched over: kuasa-market v6
 * pins the v3 module hash, so moving the hosted insurers to v4 means a new market too).
 * Deploys the v4 module, starts an instance with the same settings as v3, then proves the v4 objection rules:
 *   one objection per account, each further objection on a claim locks twice the bond (objectionBondFor).
 * State: state.coverV4 (instance) and coverV4ModuleRef. Re-running skips what is done.
 *   tsx cover-v4-demo.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, KuasaCover, submit } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const deployer = acct('merchant', 1);
const operator = acct('insurer', 1);
const pool = acct('insurer', 0);

if (!st.coverV4ModuleRef) {
  const source = new Uint8Array(readFileSync(new URL('../contracts/kuasa-cover/concordium-out/module.wasm.v1', import.meta.url)));
  const r = await submit(grpc, Transaction.deployModule({ source }) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  st.coverV4ModuleRef = String(s.moduleDeployed?.contents ?? s.rejectReason?.contents ?? '');
  if (!st.coverV4ModuleRef) throw new Error(`deploy failed: ${JSON.stringify(s, bigintJson)}`);
  save();
  console.log('v4 module', st.coverV4ModuleRef, link(r.hash));
}
if (!st.coverV4) {
  // InitParams as v3: operator, registry, auto_pay_limit, objection_window_ms, objection_bond (1 CCD), pool
  const init = new Uint8Array([...operator.address.decodedAddress, ...new Uint8Array(new BigUint64Array([BigInt(st.registry), 0n, 10_000_000n, 120_000n, 1_000_000n]).buffer), ...pool.address.decodedAddress]);
  const r = await submit(grpc, Transaction.initContract({
    amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(st.coverV4ModuleRef),
    initName: sdk.ContractName.fromString('kuasa_cover'), param: sdk.Parameter.fromBuffer(ab(init)),
  }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
  st.coverV4 = String(s.contractInitialized.address.index);
  save();
  console.log('kuasa-cover v4', `<${st.coverV4},0>`, link(r.hash));
}

const cover = new KuasaCover(grpc, BigInt(st.coverV4));
const contract = sdk.ContractAddress.create(BigInt(st.coverV4), 0n);
const bondFor = async (claim: bigint) => {
  const r = await grpc.invokeContract({ contract, method: sdk.ReceiveName.fromString('kuasa_cover.objectionBondFor'), parameter: sdk.Parameter.fromBuffer(ab(new Uint8Array(new BigUint64Array([claim]).buffer))) });
  if (r.tag !== 'success' || !r.returnValue) return null;
  const b = new Uint8Array(sdk.ReturnValue.toBuffer(r.returnValue));
  return new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true); // Amount: u64 LE micro CCD
};

// a policy for Alice's agent under her current mandate, a claim, a positive assessment
const alice = st.mandates.alice;
const holder = acct('alice', 0);
const payer = acct('alice', 1);
const merchant = acct('merchant', 1); // a recorder of Alice's mandate: a party that may object
const now = BigInt(Date.now());
if (st.coverV4Demo?.claimId === undefined) {
  const next = async (read: (n: bigint) => Promise<unknown>) => { let n = 0n; while (await read(n)) n++; return n; };
  const pid = await next((n) => cover.policy(n));
  const p = await cover.issuePolicy({ holder: holder.address.address, agentPayer: payer.address.address, agentToken: st.agents.alice, mandate: { owner: alice.owner, id: alice.id }, kind: 'period', limit: 10_000_000n, deductible: 0n, premium: 0n, premiumTx: '00'.repeat(32), validUntilMs: now + 3_600_000n }, operator);
  console.log('policy', String(pid), link(p.hash));
  const order = (n: number) => sdk.sha256([Buffer.from(`kuasa-cover-v4-demo:${now}:${n}`)]).toString('hex');
  const cid = await next((n) => cover.claim(n));
  const c = await cover.fileClaim({ policyId: pid, kind: 'AgentMistake', amount: 3_000_000n, evidence: '11'.repeat(32), orders: [order(1), order(2)] }, payer);
  console.log('claim', String(cid), link(c.hash));
  const a = await cover.assess(cid, true, '22'.repeat(32), operator);
  console.log('assessed (positive): the objection window opens', link(a.hash));
  st.coverV4Demo = { policyId: String(pid), claimId: String(cid), steps: [p.hash, c.hash, a.hash] };
  save();
}
const cid = BigInt(st.coverV4Demo.claimId);
console.log('bond for the first objection:', Number(await bondFor(cid)) / 1e6, 'CCD');
const o1 = await cover.objectClaim(cid, merchant, 1_000_000n);
console.log('the merchant objects with 1 CCD', link(o1.hash));
const again = await cover.objectClaim(cid, merchant, 2_000_000n).then(() => 'accepted (wrong!)', (e: Error) => `refused: ${e.message.slice(0, 80)}`);
console.log('the merchant objects again:', again);
console.log('bond for the next objection:', Number(await bondFor(cid)) / 1e6, 'CCD');
const cheap = await cover.objectClaim(cid, holder, 1_000_000n).then(() => 'accepted (wrong!)', (e: Error) => `refused: ${e.message.slice(0, 80)}`);
console.log('the holder objects with only 1 CCD:', cheap);
const o2 = await cover.objectClaim(cid, holder, 2_000_000n);
console.log('the holder objects with 2 CCD', link(o2.hash));
console.log('bond for the next objection:', Number(await bondFor(cid)) / 1e6, 'CCD');
const d = await cover.decide(cid, false, operator);
console.log('a human rejects the claim: both objections were upheld, both bonds go back', link(d.hash));
st.coverV4Demo.steps.push(o1.hash, o2.hash, d.hash);
save();
process.exit(0);
