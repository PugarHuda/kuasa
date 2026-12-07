/**
 * kuasa-cover v6 preview, end to end on testnet, next to the live v5.1 book (which it does not touch):
 *   1. deploy kuasa-registry v2 (receipts kept in state) and kuasa-cover v6 (claims without the operator)
 *   2. Alice issues a mandate on registry v2; the insurer issues her agent a policy, for a premium paid in EUDemo
 *   3. her agent pays the shop twice for the same loaf (EUDemo); the shop records both receipts on registry v2
 *   4. someone else entirely (an investor account, not the insurer) files the claim: fileParametric. The contract
 *      reads the two receipts itself and assesses the claim; the objection window starts
 *   5. after the window, the same outsider finalizes it: the contract approves the claim and pays them the bounty
 *   6. the insurer sends the payout (EUDemo) and records it, as for any approved claim
 * Writes scripts/lib/v6-preview.json. Usage: tsx v6-preview.ts (resumes from .kuasa/state.json v6Preview).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, KuasaCover, KuasaRegistry, submit, type Wallet } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const v6 = (st.v6Preview ??= {}) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const u64 = (v: bigint) => [...new Uint8Array(new BigUint64Array([v]).buffer)];
const hex = (h: string) => [...Buffer.from(h, 'hex')];
const step = (n: string, what: string, hash?: string) => { console.log(`${n} ${what}${hash ? `\n   ${link(hash)}` : ''}`); if (hash) (v6.txs ??= {})[n] = hash; save(); };

const deployer = acct('merchant', 1), owner = acct('alice', 0), agent = acct('alice', 1), shop = acct('merchant', 0);
const operator = acct('insurer', 1), pool = acct('insurer', 0), outsider = acct('investor', 1);
const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
async function eudemo(from: Wallet & { key?: string }, toAddr: string, micro: bigint, memo: string, key: string) {
  const h = await sdk.Token.transfer(token, from.address, { recipient: sdk.AccountAddress.fromBase58(toAddr), amount: sdk.TokenAmount.create(micro, 6), memo: sdk.CborMemo.fromString(memo) }, sdk.buildBasicAccountSigner(key), undefined, { autoScale: false, validate: true });
  await grpc.waitForTransactionFinalization(h);
  return sdk.TransactionHash.toHexString(h);
}
const keyOf = (name: string, n: number) => (JSON.parse(readFileSync(new URL(`../.kuasa/accounts/${name}.json`, import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === n)!.key;

async function deploy(path: string, label: string) {
  const source = new Uint8Array(readFileSync(new URL(path, import.meta.url)));
  const r = await submit(grpc, Transaction.deployModule({ source }) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  const ref = String(s.moduleDeployed?.contents ?? '');
  if (!ref) throw new Error(`${label} deploy failed: ${JSON.stringify(s, bigintJson)}`);
  return { ref, hash: r.hash };
}
async function init(ref: string, name: string, param: number[]) {
  const r = await submit(grpc, Transaction.initContract({ amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(ref), initName: sdk.ContractName.fromString(name), param: sdk.Parameter.fromBuffer(ab(new Uint8Array(param))) }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  if (!s.contractInitialized) throw new Error(`${name} init failed: ${JSON.stringify(s, bigintJson)}`);
  return { index: BigInt(s.contractInitialized.address.index), hash: r.hash };
}
async function cover(method: string, param: number[], from: Wallet, microCcd = 0n) {
  const r = await submit(grpc, Transaction.updateContract({ amount: sdk.CcdAmount.fromMicroCcd(microCcd), address: sdk.ContractAddress.create(BigInt(v6.cover), 0n), receiveName: sdk.ReceiveName.fromString(`kuasa_cover.${method}`), message: sdk.Parameter.fromBuffer(ab(new Uint8Array(param))) }, sdk.Energy.create(60_000)) as Transaction.Builder, from);
  const s = r.summary.summary as any;
  if (!s || 'rejectReason' in s || s.transactionType === 'failed') throw new Error(`kuasa_cover.${method} rejected (tx ${r.hash}): ${JSON.stringify(s?.rejectReason ?? s, bigintJson)}`);
  return r;
}

// 1. contracts
if (!v6.registry) {
  const m = await deploy('../contracts/kuasa-registry-v2/concordium-out/module.wasm.v1', 'registry v2');
  step('1a', `kuasa-registry v2 module ${m.ref}`, m.hash);
  const i = await init(m.ref, 'kuasa', []);
  Object.assign(v6, { registryModuleRef: m.ref, registry: String(i.index) });
  step('1b', `kuasa-registry v2 <${i.index},0>`, i.hash);
}
if (!v6.cover) {
  const m = await deploy('../contracts/kuasa-cover-v6/concordium-out/module.wasm.v1', 'cover v6');
  step('1c', `kuasa-cover v6 module ${m.ref}`, m.hash);
  // InitParams: operator, registry v2, auto-pay limit 10 EUDemo, objection window 2 min, objection bond 1 CCD, pool
  const i = await init(m.ref, 'kuasa_cover', [...operator.address.decodedAddress, ...u64(BigInt(v6.registry)), ...u64(0n), ...u64(10_000_000n), ...u64(120_000n), ...u64(1_000_000n), ...pool.address.decodedAddress]);
  Object.assign(v6, { coverModuleRef: m.ref, cover: String(i.index) });
  step('1d', `kuasa-cover v6 <${i.index},0> (operator: Kuasa Cover's key; reads registry v2)`, i.hash);
}
if (!v6.txs?.['1e']) {
  // receipts count only from merchants the insurer listed (never the policy holder or the agent itself)
  const r = await cover('setMerchant', [...shop.address.decodedAddress, 1], operator);
  step('1e', `the insurer lists the shop ${shop.address.address.slice(0, 8)}… as a merchant whose receipts count`, r.hash);
}
const registry = new KuasaRegistry(grpc, BigInt(v6.registry));
const book = new KuasaCover(grpc, BigInt(v6.cover));

// 2. mandate and policy
if (!v6.mandateId) {
  v6.mandateId = createHash('sha256').update(`kuasa v6 preview mandate ${Date.now()}`).digest('hex');
  const r = await registry.issue({ id: v6.mandateId, payer: agent.address.address, agentRegistry: { index: 12802n, subindex: 0n }, agentToken: 'ee04000000000000', uri: 'https://github.com/PugarHuda/kuasa/blob/main/docs/V6.md', maxTotal: 50_000_000n, validUntilMs: BigInt(Date.now() + 7 * 86_400_000), recorders: [shop.address.address] }, owner);
  step('2a', `Alice's mandate on registry v2: 50 EUDemo, this shop records`, r.hash);
}
if (v6.policy === undefined) {
  const premiumTx = await eudemo(agent, pool.address.address, 100_000n, 'kuasa v6 preview premium', keyOf('alice', 1));
  step('2b', 'premium 0.1 EUDemo paid to the pool', premiumTx);
  const r = await book.issuePolicy({ holder: owner.address.address, agentPayer: agent.address.address, agentToken: 'ee04000000000000', mandate: { owner: owner.address.address, id: v6.mandateId }, kind: 'period', limit: 10_000_000n, deductible: 1_000_000n, premium: 100_000n, premiumTx, validUntilMs: BigInt(Date.now() + 86_400_000) }, operator);
  v6.policy = String(KuasaCover.idFromEvents(r.summary, BigInt(v6.cover)));
  step('2c', `policy ${v6.policy}: 10 EUDemo of cover for a day, 1 EUDemo deductible`, r.hash);
}

// 3. the mistake: two payments for one loaf, both recorded by the shop
if (!v6.orders) {
  const orders: string[] = [];
  for (const n of [1, 2]) {
    const pay = await eudemo(agent, shop.address.address, 3_000_000n, 'kuasa v6 preview: sourdough loaf', keyOf('alice', 1));
    step(`3${n === 1 ? 'a' : 'c'}`, `payment ${n}: 3 EUDemo for the sourdough loaf`, pay);
    const order = createHash('sha256').update(`loaf ${pay} ${randomBytes(8).toString('hex')}`).digest('hex');
    const r = await registry.recordReceipt(owner.address.address, v6.mandateId, order, pay, 3_000_000n, shop);
    step(`3${n === 1 ? 'b' : 'd'}`, `the shop records receipt ${n} on registry v2 (order ${order.slice(0, 8)}…)`, r.hash);
    orders.push(order);
  }
  v6.orders = orders;
  save();
}

// 4. an outsider files it; the contract checks the receipts itself
if (v6.claim === undefined) {
  await cover('setBounty', u64(500_000n), operator); // 0.5 CCD per approved parametric claim
  const f = await cover('fundBounty', [], outsider, 2_000_000n);
  step('4a', 'the bounty pool is funded with 2 CCD (anyone can); 0.5 CCD per approved claim', f.hash);
  const r = await cover('fileParametric', [...u64(BigInt(v6.policy)), ...hex(v6.orders[0]), ...hex(v6.orders[1])], outsider);
  v6.claim = String(KuasaCover.idFromEvents(r.summary, BigInt(v6.cover)));
  v6.filedAt = Date.now();
  step('4b', `an outsider (${outsider.address.address.slice(0, 8)}…, not the insurer) files claim ${v6.claim}: the contract read both receipts and assessed it`, r.hash);
}
console.log('   claim now:', JSON.stringify(await book.claim(BigInt(v6.claim)), bigintJson));

// 5. after the objection window, the outsider finalizes it and is paid the bounty
if (!v6.txs?.['5']) {
  const wait = Number(v6.filedAt) + 125_000 - Date.now();
  if (wait > 0) { console.log(`   waiting ${Math.ceil(wait / 1000)} s for the objection window`); await new Promise((r) => setTimeout(r, wait)); }
  const r = await cover('finalizeParametric', u64(BigInt(v6.claim)), outsider);
  step('5', `the outsider finalizes claim ${v6.claim}: approved by the contract, 0.5 CCD bounty paid to them`, r.hash);
}

// 6. the insurer pays and records it
if (!v6.txs?.['6b']) {
  const payout = await eudemo(pool, agent.address.address, 2_000_000n, `kuasa v6 preview claim ${v6.claim}`, keyOf('insurer', 0));
  step('6a', 'the insurer pays 2 EUDemo (3 less the 1 EUDemo deductible) to the agent', payout);
  const r = await book.recordPayout(BigInt(v6.claim), payout, 2_000_000n, operator);
  step('6b', `claim ${v6.claim} recorded as paid`, r.hash);
}
console.log('   claim now:', JSON.stringify(await book.claim(BigInt(v6.claim)), bigintJson));
writeFileSync(new URL('./lib/v6-preview.json', import.meta.url), JSON.stringify({ registryV2: `<${v6.registry},0>`, coverV6: `<${v6.cover},0>`, registryModuleRef: v6.registryModuleRef, coverModuleRef: v6.coverModuleRef, mandateId: v6.mandateId, policy: v6.policy, claim: v6.claim, orders: v6.orders, txs: v6.txs }, null, 2));
console.log('wrote scripts/lib/v6-preview.json');
process.exit(0);
