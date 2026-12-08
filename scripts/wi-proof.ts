/**
 * A wrong item paid without Kuasa assessing it (kuasa-cover v8 `fileWrongItem`, production book):
 *   1. Alice's agent buys a bottle; the shop records the receipt and signs, with its recorder's listed Ed25519 key, the
 *      sku it agreed to ship (a Rioja) and the sku it shipped (a Cava): the notes its GET /delivery/<tx>/v8 serves
 *   2. an outsider files the claim with both notes; the contract reads the receipt and checks both signatures itself
 *   3. the hosted insurer adopts it and, after the window, finalizes and pays it
 * Writes scripts/lib/wi-proof.json. Usage: tsx wi-proof.ts (after dvm-proof.ts made the policy; resumes).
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
const dp = st.dvmProof as { policy: string; mandateId: string };
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const BOOK = String(st.cover);
const book = new KuasaCover(grpc, BigInt(BOOK));
const registry = new KuasaRegistry(grpc, BigInt(st.registry));
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const step = (n: string, what: string, hash?: string) => { console.log(`${n} ${what}${hash ? `\n   ${link(hash)}` : ''}`); if (hash) (wp.txs ??= {})[n] = hash; save(); };
const keyOf = (name: string, n: number) => (JSON.parse(readFileSync(new URL(`../.kuasa/accounts/${name}.json`, import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === n)!.key;
const owner = acct('alice', 0), agent = acct('alice', 1), shop = acct('merchant', 0), recorder = acct('merchant', 1), outsider = acct('investor', 1);
if (!dp?.policy) throw new Error('run dvm-proof.ts first (it issues the policy on the production book)');

if (!wp.order) {
  const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
  const h = await sdk.Token.transfer(token, agent.address, { recipient: shop.address, amount: sdk.TokenAmount.create(3_000_000n, 6), memo: sdk.CborMemo.fromString('kuasa wi proof: Rioja Reserva') }, sdk.buildBasicAccountSigner(keyOf('alice', 1)), undefined, { autoScale: false, validate: true });
  await grpc.waitForTransactionFinalization(h);
  const pay = sdk.TransactionHash.toHexString(h);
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
