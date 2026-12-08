/**
 * A wrong item paid without Kuasa assessing it (kuasa-cover v8 `fileWrongItem`, production book):
 *   1. Alice's agent buys a bottle; the shop records the receipt and signs, with its recorder's listed Ed25519 key, the
 *      sku it agreed to ship (a Rioja) and the sku it shipped (a Cava): the notes its GET /delivery/<tx>/v8 serves
 *   2. an outsider files the claim with both notes; the contract reads the receipt and checks both signatures itself
 *   3. the hosted insurer adopts it and, after the window, finalizes and pays it
 * Writes scripts/lib/wi-proof.json. Usage: tsx wi-proof.ts (resumes from .kuasa/state.json wiProof).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import * as sdk from '@concordium/web-sdk';
import { bigintJson, connect, KuasaCover, KuasaRegistry } from '@kuasa/chain';
import { signSkuNote } from '@kuasa/merchant';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const wp = (st.wiProof ??= {}) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const BOOK = String(st.cover);
const book = new KuasaCover(grpc, BigInt(BOOK));
const registry = new KuasaRegistry(grpc, BigInt(st.registry));
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const step = (n: string, what: string, hash?: string) => { console.log(`${n} ${what}${hash ? `\n   ${link(hash)}` : ''}`); if (hash) (wp.txs ??= {})[n] = hash; save(); };
const keyOf = (name: string, n: number) => (JSON.parse(readFileSync(new URL(`../.kuasa/accounts/${name}.json`, import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === n)!.key;
const owner = acct('alice', 0), agent = acct('alice', 1), shop = acct('merchant', 0), recorder = acct('merchant', 1), outsider = acct('investor', 1), operator = acct('insurer', 1), pool = acct('insurer', 0);
const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
const eudemo = async (to: string, micro: bigint, memo: string) => {
  const h = await sdk.Token.transfer(token, agent.address, { recipient: sdk.AccountAddress.fromBase58(to), amount: sdk.TokenAmount.create(micro, 6), memo: sdk.CborMemo.fromString(memo) }, sdk.buildBasicAccountSigner(keyOf('alice', 1)), undefined, { autoScale: false, validate: true });
  await grpc.waitForTransactionFinalization(h);
  return sdk.TransactionHash.toHexString(h);
};
// its own mandate and policy, so the proof stands alone
if (!wp.mandateId) {
  wp.mandateId = createHash('sha256').update(`kuasa wi proof mandate ${Date.now()}`).digest('hex');
  step('0a', 'a mandate for Alice on registry v2: 20 EUDemo, written to by the listed recorder', (await registry.issue({ id: wp.mandateId, payer: agent.address.address, agentRegistry: { index: 12802n, subindex: 0n }, agentToken: 'ee04000000000000', uri: 'https://github.com/PugarHuda/kuasa/blob/main/docs/V8.md', maxTotal: 20_000_000n, validUntilMs: BigInt(Date.now() + 7 * 86_400_000), recorders: [recorder.address.address] }, owner)).hash);
}
if (wp.policy === undefined) {
  const premiumTx = await eudemo(pool.address.address, 100_000n, 'kuasa wi proof premium');
  step('0b', 'premium 0.1 EUDemo to the Kuasa Cover pool', premiumTx);
  const r = await book.issuePolicy({ holder: owner.address.address, agentPayer: agent.address.address, agentToken: 'ee04000000000000', mandate: { owner: owner.address.address, id: wp.mandateId }, kind: 'period', limit: 10_000_000n, deductible: 500_000n, premium: 100_000n, premiumTx, validUntilMs: BigInt(Date.now() + 86_400_000) }, operator);
  wp.policy = String(KuasaCover.idFromEvents(r.summary, BigInt(BOOK)));
  step('0c', `policy ${wp.policy} on <${BOOK},0>: 10 EUDemo for a day, 0.5 EUDemo deductible`, r.hash);
}
const dp = { policy: wp.policy as string, mandateId: wp.mandateId as string };

if (!wp.order) {
  const pay = await eudemo(shop.address.address, 3_000_000n, 'kuasa wi proof: Rioja Reserva');
  step('1a', 'the agent pays 3 EUDemo for a Rioja Reserva', pay);
  const order = createHash('sha256').update(`rioja ${pay} ${randomBytes(8).toString('hex')}`).digest('hex');
  step('1b', 'the shop records the receipt on registry v2', (await registry.recordReceipt(owner.address.address, dp.mandateId, order, pay, 3_000_000n, recorder)).hash);
  Object.assign(wp, { order, payment: pay }); save();
}
const cart = signSkuNote('kuasa-cart:v1', wp.order, 'GET /wine/rioja-reserva', keyOf('merchant', 1));
const delivery = signSkuNote('kuasa-delivery:v1', wp.order, 'GET /wine/cava', keyOf('merchant', 1));
if (wp.claim === undefined) {
  const r = await book.fileWrongItem({ policyId: BigInt(dp.policy), order: wp.order, cart, delivery }, outsider);
  wp.claim = String(KuasaCover.idFromEvents(r.summary, BigInt(BOOK)));
  step('2', `an outsider files claim ${wp.claim} with the shop's two notes (agreed: a Rioja, shipped: a Cava); the contract checked the receipt and both signatures`, r.hash);
}
for (let i = 0; i < 40; i++) {
  const c = await book.claim(BigInt(wp.claim));
  if (c?.status.tag === 'Paid') { step('3', `the hosted insurer adopted it, finalized it after the window and paid ${Number(c.payout) / 1e6} EUDemo to the agent`, (c.status as { payoutTx: string }).payoutTx); break; }
  if (c?.status.tag === 'Rejected') throw new Error('vetoed: see the insurer');
  if (i % 6 === 0) console.log(`   claim ${wp.claim}: ${JSON.stringify(c?.status, bigintJson)}`);
  await new Promise((r) => setTimeout(r, 10_000));
}
writeFileSync(new URL('./lib/wi-proof.json', import.meta.url), JSON.stringify({ book: `<${BOOK},0>`, policy: dp.policy, order: wp.order, payment: wp.payment, claim: wp.claim, cart, delivery, txs: wp.txs }, null, 2));
console.log('wrote scripts/lib/wi-proof.json');
process.exit(0);
