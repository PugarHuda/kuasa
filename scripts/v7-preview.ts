/**
 * kuasa-cover v7 preview, end to end on testnet, next to the live v6 book (which it does not touch). It reads the
 * live receipt registry v2 <13287,0> and the live capital ledger's reserves root.
 *   1. deploy kuasa-cover v7; list an oracle account; vote rules 1 min commit, 1 min reveal, 10% quorum
 *   2. Alice issues a mandate on registry v2; the insurer issues her agent a policy
 *   3. oracle trigger: her agent pays the shop 2 EUDemo; the oracle attests the payment reached the chain while the
 *      seller refused it, and files the claim (fileOracle). The contract assesses it; after the window an outsider
 *      finalizes it; the insurer pays
 *   4. DVM: a claim fought over three rounds (the shop objects, the agent counters, bonds doubling) is past what the
 *      escalation game decides. The operator anchors the live reserves root; capital providers commit and reveal
 *      votes with their inclusion proofs from GET /reserves/<account>; anyone resolves it; the insurer pays
 * Writes scripts/lib/v7-preview.json. Usage: tsx v7-preview.ts (resumes from .kuasa/state.json v7Preview).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, KuasaCover, KuasaRegistry, submit, type Wallet } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const v7 = (st.v7Preview ??= {}) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const API = process.env.KUASA_API ?? 'https://kuasa-live.onrender.com';
const REGISTRY = BigInt(st.registry); // registry v2, the live one
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const u64 = (v: bigint) => [...new Uint8Array(new BigUint64Array([v]).buffer)];
const u32 = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
const u16 = (v: number) => [v & 255, (v >> 8) & 255];
const hex = (h: string) => [...Buffer.from(h, 'hex')];
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (n: string, what: string, hash?: string) => { console.log(`${n} ${what}${hash ? `\n   ${link(hash)}` : ''}`); if (hash) (v7.txs ??= {})[n] = hash; save(); };

const deployer = acct('merchant', 0), owner = acct('alice', 0), agent = acct('alice', 1), shop = acct('merchant', 0);
const operator = acct('insurer', 1), pool = acct('insurer', 0), outsider = acct('investor', 1), oracle = acct('carol', 0);
// capital providers on the live ledger whose keys this testnet setup holds (never the pool: it pays the claim)
const voters = [{ w: acct('investor', 0), approve: true }, { w: acct('teen', 1), approve: false }, { w: acct('teen', 0), approve: true }];
const keyOf = (name: string, n: number) => (JSON.parse(readFileSync(new URL(`../.kuasa/accounts/${name}.json`, import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === n)!.key;
const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
async function eudemo(from: Wallet, toAddr: string, micro: bigint, memo: string, key: string) {
  const h = await sdk.Token.transfer(token, from.address, { recipient: sdk.AccountAddress.fromBase58(toAddr), amount: sdk.TokenAmount.create(micro, 6), memo: sdk.CborMemo.fromString(memo) }, sdk.buildBasicAccountSigner(key), undefined, { autoScale: false, validate: true });
  await grpc.waitForTransactionFinalization(h);
  return sdk.TransactionHash.toHexString(h);
}
async function cover(method: string, param: number[], from: Wallet, microCcd = 0n) {
  const r = await submit(grpc, Transaction.updateContract({ amount: sdk.CcdAmount.fromMicroCcd(microCcd), address: sdk.ContractAddress.create(BigInt(v7.cover), 0n), receiveName: sdk.ReceiveName.fromString(`kuasa_cover.${method}`), message: sdk.Parameter.fromBuffer(ab(new Uint8Array(param))) }, sdk.Energy.create(80_000)) as Transaction.Builder, from);
  const s = r.summary.summary as any;
  if (!s || 'rejectReason' in s || s.transactionType === 'failed') throw new Error(`kuasa_cover.${method} rejected (tx ${r.hash}): ${JSON.stringify(s?.rejectReason ?? s, bigintJson)}`);
  return r;
}

// 1. the contract
if (!v7.moduleRef) {
  const source = new Uint8Array(readFileSync(new URL('../contracts/kuasa-cover-v7/concordium-out/module.wasm.v1', import.meta.url)));
  const d = await submit(grpc, Transaction.deployModule({ source }) as Transaction.Builder, deployer);
  const ref = String((d.summary.summary as any).moduleDeployed?.contents ?? '');
  if (!ref) throw new Error(`deploy failed: ${JSON.stringify(d.summary.summary, bigintJson)}`);
  v7.moduleRef = ref;
  step('1a', `kuasa-cover v7 module ${ref}`, d.hash);
}
if (!v7.cover) {
  const ref = v7.moduleRef as string;
  // InitParams: operator, registry v2, auto-pay limit 10 EUDemo, objection window 2 min, objection bond 0.01 CCD, pool
  const init = [...operator.address.decodedAddress, ...u64(REGISTRY), ...u64(0n), ...u64(10_000_000n), ...u64(120_000n), ...u64(10_000n), ...pool.address.decodedAddress];
  const r = await submit(grpc, Transaction.initContract({ amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(ref), initName: sdk.ContractName.fromString('kuasa_cover'), param: sdk.Parameter.fromBuffer(ab(new Uint8Array(init))) }, sdk.Energy.create(30_000)) as Transaction.Builder, deployer);
  const s = r.summary.summary as any;
  if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
  Object.assign(v7, { moduleRef: ref, cover: String(s.contractInitialized.address.index) });
  step('1b', `kuasa-cover v7 <${v7.cover},0> (operator: Kuasa Cover's key; reads registry v2 <${REGISTRY},0>)`, r.hash);
}
if (!v7.txs?.['1c']) step('1c', `the insurer lists an oracle account ${oracle.address.address.slice(0, 8)}…`, (await cover('setOracle', [...oracle.address.decodedAddress, 1], operator)).hash);
if (!v7.txs?.['1d']) step('1d', 'vote rules: 1 min to commit, 1 min to reveal, 10% of the reserves must vote', (await cover('setVoteRules', [...u64(60_000n), ...u64(60_000n), ...u16(1_000)], operator)).hash);
const registry = new KuasaRegistry(grpc, REGISTRY);
const book = new KuasaCover(grpc, BigInt(v7.cover));

// 2. mandate and policy
if (!v7.mandateId) {
  v7.mandateId = sha(`kuasa v7 preview mandate ${Date.now()}`);
  const r = await registry.issue({ id: v7.mandateId, payer: agent.address.address, agentRegistry: { index: 12802n, subindex: 0n }, agentToken: 'ee04000000000000', uri: 'https://github.com/PugarHuda/kuasa/blob/main/docs/V7.md', maxTotal: 50_000_000n, validUntilMs: BigInt(Date.now() + 7 * 86_400_000), recorders: [shop.address.address] }, owner);
  step('2a', `Alice's mandate on registry v2: 50 EUDemo, this shop records`, r.hash);
}
if (v7.policy === undefined) {
  const premiumTx = await eudemo(agent, pool.address.address, 100_000n, 'kuasa v7 preview premium', keyOf('alice', 1));
  step('2b', 'premium 0.1 EUDemo paid to the pool', premiumTx);
  const r = await book.issuePolicy({ holder: owner.address.address, agentPayer: agent.address.address, agentToken: 'ee04000000000000', mandate: { owner: owner.address.address, id: v7.mandateId }, kind: 'period', limit: 10_000_000n, deductible: 1_000_000n, premium: 100_000n, premiumTx, validUntilMs: BigInt(Date.now() + 86_400_000) }, operator);
  v7.policy = String(KuasaCover.idFromEvents(r.summary, BigInt(v7.cover)));
  v7.policyFrom = Date.now() - 60_000;
  step('2c', `policy ${v7.policy}: 10 EUDemo of cover for a day, 1 EUDemo deductible`, r.hash);
}

// 3. oracle trigger
if (!v7.oracleEvent) {
  const pay = await eudemo(agent, shop.address.address, 2_000_000n, 'kuasa v7 preview: wine pairing service', keyOf('alice', 1));
  step('3a', 'the agent pays the seller 2 EUDemo; the seller answers that settlement failed (it never delivers)', pay);
  const attestation = { kind: 'kuasa oracle attestation', v: 1, event: 'x402 payment final on-chain, settlement refused by the seller', payment: pay, payer: agent.address.address, payTo: shop.address.address, amount: '2000000', asset: 'EUDemo', at: new Date().toISOString(), oracle: oracle.address.address };
  writeFileSync(new URL('./lib/v7-oracle-attestation.json', import.meta.url), JSON.stringify(attestation, null, 2));
  Object.assign(v7, { oracleEvent: pay, oracleAt: Date.now() - 5_000, oracleEvidence: sha(JSON.stringify(attestation)) });
  save();
}
if (v7.oracleClaim === undefined) {
  const r = await cover('fileOracle', [...u64(BigInt(v7.policy)), ...u64(2_000_000n), ...hex(v7.oracleEvent), ...u64(BigInt(v7.oracleAt)), ...hex(v7.oracleEvidence)], oracle);
  v7.oracleClaim = String(KuasaCover.idFromEvents(r.summary, BigInt(v7.cover)));
  v7.oracleFiledAt = Date.now();
  step('3b', `the oracle files claim ${v7.oracleClaim} for that event (attestation sha256 ${v7.oracleEvidence.slice(0, 12)}…): the contract assesses it`, r.hash);
}
if (!v7.txs?.['3c']) {
  const wait = Number(v7.oracleFiledAt) + 125_000 - Date.now();
  if (wait > 0) { console.log(`   waiting ${Math.ceil(wait / 1000)} s for the objection window`); await sleep(wait); }
  step('3c', `an outsider finalizes claim ${v7.oracleClaim}: approved by the contract (no bounty for an oracle's filing)`, (await cover('finalizeParametric', u64(BigInt(v7.oracleClaim)), outsider)).hash);
}
if (!v7.txs?.['3e']) {
  const payout = await eudemo(pool, agent.address.address, 1_000_000n, `kuasa v7 preview claim ${v7.oracleClaim}`, keyOf('insurer', 0));
  step('3d', 'the insurer pays 1 EUDemo (2 less the 1 EUDemo deductible) to the agent', payout);
  step('3e', `claim ${v7.oracleClaim} recorded as paid`, (await book.recordPayout(BigInt(v7.oracleClaim), payout, 1_000_000n, operator)).hash);
}

// 4. DVM
if (v7.voteClaim === undefined) {
  const order = sha(`kuasa v7 disputed order ${randomBytes(8).toString('hex')}`);
  const r = await book.fileClaim({ policyId: BigInt(v7.policy), kind: 'AgentMistake', amount: 3_000_000n, evidence: sha('kuasa v7 disputed claim evidence'), orders: [order] }, agent);
  v7.voteClaim = String(KuasaCover.idFromEvents(r.summary, BigInt(v7.cover)));
  step('4a', `the agent files claim ${v7.voteClaim} (3 EUDemo, "the agent did not mean to buy this")`, r.hash);
  step('4b', 'the insurer assesses it positively', (await book.assess(BigInt(v7.voteClaim), true, Buffer.alloc(32, 1).toString('hex'), operator)).hash);
}
const vc = BigInt(v7.voteClaim);
for (let round = 1; round <= 3; round++) {
  if (v7.txs?.[`4c${round}`]) continue;
  const o = await book.objectClaim(vc, shop, await book.nextBond(vc));
  step(`4c${round}`, `round ${round}: the shop objects`, o.hash);
  const c = await book.counterObject(vc, agent, await book.nextBond(vc));
  step(`4d${round}`, `round ${round}: the agent counters (bond doubled)`, c.hash);
}
if (!v7.root) {
  const live = (await (await fetch(`${API}/reserves`)).json()) as { root: { hash: string; sum: string } };
  const providers = (await (await fetch(`${API}/capital`)).json()) as { providers: unknown[] };
  Object.assign(v7, { root: live.root.hash, rootSum: live.root.sum });
  step('4e', `the operator anchors the live capital ledger's reserves root (${live.root.hash.slice(0, 12)}…, ${Number(live.root.sum) / 1e6} EUDemo over ${providers.providers.length} providers)`, (await book.anchorReserves(live.root.hash, BigInt(live.root.sum), providers.providers.length, operator)).hash);
}
if (!v7.txs?.['4f']) { step('4f', `three rounds are past the escalation game: an outsider opens the vote on claim ${vc}`, (await cover('startVote', u64(vc), outsider)).hash); v7.voteStartedAt = Date.now(); save(); }
const salts = (v7.salts ??= {}) as Record<string, string>;
const proofs = (v7.proofs ??= {}) as Record<string, { balance: string; path: { hash: string; sum: string; left: boolean }[] }>;
for (const { w, approve } of voters) {
  const a = w.address.address;
  if (v7.txs?.[`4g-${a.slice(0, 6)}`]) continue;
  const p = (await (await fetch(`${API}/reserves/${a}`)).json()) as { root: { hash: string }; proof: { leaf: { balance: string }; path: { hash: string; sum: string; left: boolean }[] } };
  if (p.root.hash !== v7.root) throw new Error(`the ledger moved since the snapshot (${p.root.hash}); this voter's proof would not reach the anchored root`);
  proofs[a] = { balance: p.proof.leaf.balance, path: p.proof.path };
  salts[a] = randomBytes(32).toString('hex');
  const commitment = sha(Buffer.concat([Buffer.from([approve ? 1 : 0]), Buffer.from(salts[a], 'hex'), Buffer.from(w.address.decodedAddress)]));
  step(`4g-${a.slice(0, 6)}`, `provider ${a.slice(0, 8)}… (${Number(p.proof.leaf.balance) / 1e6} EUDemo of capital) commits a sealed vote`, (await cover('commitVote', [...u64(vc), ...hex(commitment)], w)).hash);
}
{
  const wait = Number(v7.voteStartedAt) + 62_000 - Date.now();
  if (wait > 0) { console.log(`   waiting ${Math.ceil(wait / 1000)} s for the commit phase to end`); await sleep(wait); }
}
for (const { w, approve } of voters) {
  const a = w.address.address;
  if (v7.txs?.[`4h-${a.slice(0, 6)}`]) continue;
  const p = proofs[a];
  const path = p.path.flatMap((s) => [...hex(s.hash), ...u64(BigInt(s.sum)), s.left ? 1 : 0]);
  const param = [...u64(vc), approve ? 1 : 0, ...hex(salts[a]), ...u64(BigInt(p.balance)), ...u32(p.path.length), ...path];
  step(`4h-${a.slice(0, 6)}`, `provider ${a.slice(0, 8)}… reveals ${approve ? 'approve' : 'reject'}; the contract checks its balance against the anchored root`, (await cover('revealVote', param, w)).hash);
}
if (!v7.txs?.['4i']) {
  const wait = Number(v7.voteStartedAt) + 124_000 - Date.now();
  if (wait > 0) { console.log(`   waiting ${Math.ceil(wait / 1000)} s for the reveal phase to end`); await sleep(wait); }
  step('4i', `anyone resolves the vote: the stake majority decides claim ${vc}`, (await cover('resolveVote', u64(vc), outsider)).hash);
}
const c = await book.claim(vc);
console.log('   claim now:', JSON.stringify(c, bigintJson));
if (c?.status.tag === 'Approved' && !v7.txs?.['4k']) {
  const payout = await eudemo(pool, agent.address.address, 2_000_000n, `kuasa v7 preview claim ${vc}`, keyOf('insurer', 0));
  step('4j', 'the insurer pays 2 EUDemo (3 less the deductible) to the agent', payout);
  step('4k', `claim ${vc} recorded as paid`, (await book.recordPayout(vc, payout, 2_000_000n, operator)).hash);
}
writeFileSync(new URL('./lib/v7-preview.json', import.meta.url), JSON.stringify({ coverV7: `<${v7.cover},0>`, moduleRef: v7.moduleRef, registry: `<${REGISTRY},0>`, oracle: oracle.address.address, mandateId: v7.mandateId, policy: v7.policy, oracleClaim: v7.oracleClaim, voteClaim: v7.voteClaim, reservesRoot: v7.root, txs: v7.txs }, null, 2));
console.log('wrote scripts/lib/v7-preview.json');
process.exit(0);
