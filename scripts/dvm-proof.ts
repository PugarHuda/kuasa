/**
 * The capital providers' vote on the production book (kuasa-cover v8 <13310,0>), with the hosted insurer in the loop:
 *   1. the insurer issues Alice's agent a 30 EUDemo policy; the agent pays the shop 12 EUDemo twice for one order and
 *      the shop records both receipts
 *   2. the hosted insurer spots the duplicate and files it (fileParametric); the payout (11.5 EUDemo) is above its
 *      automatic limit, so it objects on-chain itself: a human would have to decide
 *   3. the dispute runs three rounds (the agent counters; the hosted insurer objects again each time), the end of the
 *      escalation game; anyone opens the vote, capital providers commit and reveal with proofs against the snapshot
 *   4. anyone resolves it; the hosted insurer reads the result from the chain and pays what the vote approved, and
 *      moves 1% of the losing voter's weight to the winners
 * Writes scripts/lib/dvm-proof.json. Usage: tsx dvm-proof.ts (resumes from .kuasa/state.json dvmProof).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import * as sdk from '@concordium/web-sdk';
import { bigintJson, connect, KuasaCover, KuasaRegistry } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const dp = (st.dvmProof ??= {}) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const API = process.env.KUASA_API ?? 'https://kuasa-live.onrender.com';
const BOOK = String(st.cover);
const book = new KuasaCover(grpc, BigInt(BOOK));
const registry = new KuasaRegistry(grpc, BigInt(st.registry));
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (n: string, what: string, hash?: string) => { console.log(`${n} ${what}${hash ? `\n   ${link(hash)}` : ''}`); if (hash) (dp.txs ??= {})[n] = hash; save(); };
const keyOf = (name: string, n: number) => (JSON.parse(readFileSync(new URL(`../.kuasa/accounts/${name}.json`, import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === n)!.key;
const owner = acct('alice', 0), agent = acct('alice', 1), shop = acct('merchant', 0), recorder = acct('merchant', 1), operator = acct('insurer', 1), pool = acct('insurer', 0), outsider = acct('investor', 1);
const voters = [{ w: acct('investor', 0), approve: true }, { w: acct('teen', 1), approve: false }, { w: acct('teen', 0), approve: true }];
const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
async function eudemo(from: typeof agent, to: string, micro: bigint, memo: string, key: string) {
  const h = await sdk.Token.transfer(token, from.address, { recipient: sdk.AccountAddress.fromBase58(to), amount: sdk.TokenAmount.create(micro, 6), memo: sdk.CborMemo.fromString(memo) }, sdk.buildBasicAccountSigner(key), undefined, { autoScale: false, validate: true });
  await grpc.waitForTransactionFinalization(h);
  return sdk.TransactionHash.toHexString(h);
}

// 1. the policy and the duplicate payment
if (!dp.mandateId) {
  // a mandate whose receipts the shop's listed recorder writes (the receipts the contract counts)
  dp.mandateId = createHash('sha256').update(`kuasa dvm proof mandate ${Date.now()}`).digest('hex');
  const r = await registry.issue({ id: dp.mandateId, payer: agent.address.address, agentRegistry: { index: 12802n, subindex: 0n }, agentToken: 'ee04000000000000', uri: 'https://github.com/PugarHuda/kuasa/blob/main/docs/V7.md', maxTotal: 50_000_000n, validUntilMs: BigInt(Date.now() + 7 * 86_400_000), recorders: [recorder.address.address] }, owner);
  step('1m', 'a mandate for Alice on registry v2: 50 EUDemo, written to by the recorder the contract lists', r.hash);
}
if (dp.policy === undefined) {
  const premiumTx = await eudemo(agent, pool.address.address, 100_000n, 'kuasa dvm proof premium', keyOf('alice', 1));
  step('1a', 'premium 0.1 EUDemo to the Kuasa Cover pool', premiumTx);
  const r = await book.issuePolicy({ holder: owner.address.address, agentPayer: agent.address.address, agentToken: 'ee04000000000000', mandate: { owner: owner.address.address, id: dp.mandateId }, kind: 'period', limit: 30_000_000n, deductible: 500_000n, premium: 100_000n, premiumTx, validUntilMs: BigInt(Date.now() + 86_400_000) }, operator);
  dp.policy = String(KuasaCover.idFromEvents(r.summary, BigInt(BOOK)));
  step('1b', `policy ${dp.policy} on <${BOOK},0>: 30 EUDemo for a day, 0.5 EUDemo deductible`, r.hash);
}
if (!dp.orders) {
  const orders: string[] = [];
  for (const n of [1, 2]) {
    const pay = await eudemo(agent, shop.address.address, 12_000_000n, 'kuasa dvm proof: a case of Rioja', keyOf('alice', 1));
    step(`1${n === 1 ? 'c' : 'e'}`, `payment ${n}: 12 EUDemo for the same case of wine`, pay);
    const order = createHash('sha256').update(`rioja case ${pay} ${randomBytes(8).toString('hex')}`).digest('hex');
    const r = await registry.recordReceipt(owner.address.address, dp.mandateId, order, pay, 12_000_000n, recorder);
    step(`1${n === 1 ? 'd' : 'f'}`, `the shop records receipt ${n} on registry v2`, r.hash);
    orders.push(order);
  }
  dp.orders = orders; save();
}

// 2. the hosted insurer files it and objects (above its automatic limit)
while (dp.claim === undefined) {
  for (let i = 0n; ; i++) {
    const c = await book.claim(i);
    if (!c) break;
    if (c.orders.length === 2 && dp.orders.every((o: string) => c.orders.includes(o))) { dp.claim = String(i); save(); break; }
  }
  if (dp.claim === undefined) { console.log('   waiting for the insurer to file the duplicate'); await sleep(15_000); }
}
const claim = BigInt(dp.claim);
console.log(`2  the hosted insurer filed claim ${claim} itself (fileParametric)`);
while (!dp.txs?.['3a'] && !(await book.dispute(claim))?.standing) { console.log('   waiting for the insurer\'s objection (the payout is above its automatic limit)'); await sleep(15_000); }
console.log('   the insurer objected on-chain: a human would decide; the claimant side answers instead');

// 3. three rounds, then the vote
const answer = async (n: string, who: typeof agent, what: string, counter: boolean) => {
  if (dp.txs?.[n]) return;
  const bond = await book.nextBond(claim);
  const r = counter ? await book.counterObject(claim, who, bond) : await book.objectClaim(claim, who, bond);
  step(n, `${what} (bond ${Number(bond) / 1e6} CCD)`, r.hash);
};
// the insurer answers every counter by objecting again (it holds the claim for a human), so the game runs its rounds
const reobjected = async (n: string, round: number) => {
  if (dp.txs?.[n]) return;
  for (let i = 0; i < 60; i++) { const d = await book.dispute(claim); if (d?.standing && d.round >= round) break; await sleep(5_000); }
  const d = await book.dispute(claim);
  if (!d?.standing) throw new Error('the insurer did not object again');
  (dp.txs ??= {})[n] = `insurer objection, round ${d.round + 1}`; save();
  console.log(`${n} round ${d.round + 1}: the hosted insurer objects again (bond ${Number(d.lastBond) / 1e6} CCD)`);
};
await answer('3a', agent, 'round 1: the agent counters the insurer objection', true);
await reobjected('3b', 1);
await answer('3c', agent, 'round 2: the agent counters', true);
await reobjected('3d', 2);
await answer('3e', agent, 'round 3: the agent counters: the escalation game is over', true);
if (!dp.txs?.['3f']) { step('3f', 'anyone opens the capital providers\' vote', (await book.startVote(claim, outsider)).hash); dp.voteOpenedAt = Date.now(); save(); }
const v0 = (await book.vote(claim))!;
const salts = (dp.salts ??= {}) as Record<string, string>;
for (const { w, approve } of voters) {
  const a = w.address.address, k = `3g-${a.slice(0, 6)}`;
  if (dp.txs?.[k]) continue;
  salts[a] ??= randomBytes(32).toString('hex'); save();
  step(k, `provider ${a.slice(0, 8)}… seals its vote`, (await book.commitVote(claim, KuasaCover.voteCommitment(approve, salts[a], a), w)).hash);
}
const until = async (t: number, what: string) => { const ms = t - Date.now(); if (ms > 0) { console.log(`   waiting ${Math.ceil(ms / 1000)} s for ${what}`); await sleep(ms); } };
await until(v0.commitEnd + 5_000, 'the commit phase to end');
for (const { w, approve } of voters) {
  const a = w.address.address, k = `3h-${a.slice(0, 6)}`;
  if (dp.txs?.[k]) continue;
  const p = await (await fetch(`${API}/reserves/${a}?root=${v0.root}`)).json() as { proof?: { leaf: { balance: string }; path: { hash: string; sum: string; left: boolean }[] }; error?: string };
  if (!p.proof) throw new Error(`no proof for ${a} against the vote's root ${v0.root}: ${p.error}`);
  step(k, `provider ${a.slice(0, 8)}… reveals ${approve ? 'approve' : 'reject'} with ${Number(p.proof.leaf.balance) / 1e6} EUDemo of capital, proven against the snapshot`, (await book.revealVote({ claimId: claim, approve, saltHex: salts[a], balance: BigInt(p.proof.leaf.balance), path: p.proof.path }, w)).hash);
}
await until(v0.revealEnd + 5_000, 'the reveal phase to end');
if (!dp.txs?.['4a']) step('4a', 'anyone resolves the vote', (await book.resolveVote(claim, outsider)).hash);
console.log('   vote now:', JSON.stringify(await book.vote(claim), bigintJson));

// 4. the hosted insurer pays what the vote approved
for (let i = 0; i < 90; i++) {
  const c = await book.claim(claim);
  if (c?.status.tag === 'Paid') { step('4b', `the hosted insurer read the vote from the chain and paid ${Number(c.payout) / 1e6} EUDemo to the agent`, (c.status as { payoutTx: string }).payoutTx); break; }
  if (i % 6 === 0) console.log(`   claim ${claim}: ${c?.status.tag}`);
  await sleep(10_000);
}
writeFileSync(new URL('./lib/dvm-proof.json', import.meta.url), JSON.stringify({ book: `<${BOOK},0>`, policy: dp.policy, claim: dp.claim, orders: dp.orders, root: v0.root, txs: dp.txs }, null, 2));
console.log('wrote scripts/lib/dvm-proof.json');
process.exit(0);
