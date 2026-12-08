import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UptoClient, UptoFacilitator, uptoRefund, uptoServer } from '../src/upto.js';

const SELLER = 'seller', BUYER = 'buyer';
const req = (amount: string, payTo = SELLER) => ({ scheme: 'upto', network: 'ccd:testnet', asset: 'EUDemo', amount, payTo });
const payload = (max: string) => ({ x402Version: 2, accepted: req(max), payload: { signed: max } });

function fake() {
  const calls: { verify: unknown[]; settle: unknown[]; refunds: [string, bigint, string, string][] } = { verify: [], settle: [], refunds: [] };
  const exact = {
    verify: async (p: never, r: never) => { calls.verify.push([p, r]); return { isValid: true, payer: BUYER }; },
    settle: async (p: never, r: { amount: string; network: string }) => { calls.settle.push([p, r]); return { success: true, transaction: 'tx1', network: r.network, payer: BUYER }; },
    getExtra: () => ({ feePayer: 'sponsor' }),
    getSigners: () => ['sponsor'],
  };
  let fail = false;
  const f = new UptoFacilitator(exact, async (to, amount, asset, ref) => { if (fail) throw new Error('node down'); calls.refunds.push([to, amount, asset, ref]); return 'refund-tx'; }, new Set([SELLER]));
  return { f, calls, failRefunds: () => { fail = true; } };
}

test('uptoRefund: the unused part, never negative, never above the maximum', () => {
  assert.equal(uptoRefund(1_000_000n, 300_000n), 700_000n);
  assert.equal(uptoRefund(1_000_000n, 1_000_000n), 0n);
  assert.throws(() => uptoRefund(1_000_000n, 1_000_001n));
  assert.throws(() => uptoRefund(1_000_000n, -1n));
});

test('verify checks the signed maximum as exact, even when the seller lowered the amount', async () => {
  const { f, calls } = fake();
  assert.equal((await f.verify(payload('1000000'), req('300000'))).isValid, true);
  const [p, r] = calls.verify[0] as [{ accepted: { scheme: string } }, { scheme: string; amount: string }];
  assert.deepEqual([p.accepted.scheme, r.scheme, r.amount], ['exact', 'exact', '1000000']);
});

test('settle takes the maximum, refunds the rest at once and reports what was charged', async () => {
  const { f, calls } = fake();
  const s = await f.settle(payload('1000000'), req('300000'));
  assert.equal(s.success, true);
  assert.equal(s.amount, '300000');
  assert.deepEqual((calls.settle[0] as [unknown, { amount: string }])[1].amount, '1000000', 'the signed transfer is the maximum');
  assert.deepEqual(calls.refunds, [[BUYER, 700_000n, 'EUDemo', 'tx1']]);
  assert.deepEqual(s.extensions?.upto, { max: '1000000', used: '300000', refund: '700000', refundTx: 'refund-tx' });
});

test('nothing to refund when the whole maximum was used', async () => {
  const { f, calls } = fake();
  const s = await f.settle(payload('1000000'), req('1000000'));
  assert.equal(calls.refunds.length, 0);
  assert.equal((s.extensions?.upto as { refund: string }).refund, '0');
});

test('a seller cannot charge more than the buyer signed, and only delegated sellers settle', async () => {
  const { f, calls } = fake();
  assert.equal((await f.settle(payload('1000000'), req('1000001'))).errorReason, 'upto_invalid_amount');
  assert.equal((await f.settle(payload('1000000'), req('300000', 'other'))).errorReason, 'upto_unsupported_seller');
  assert.equal((await f.verify(payload('1000000'), req('1000000', 'other'))).isValid, false);
  assert.equal(calls.settle.length, 0, 'no money moved');
});

test('a refund that fails leaves the payment standing and the refund owed (the UP10 cover term)', async () => {
  const { f, failRefunds } = fake();
  failRefunds();
  const s = await f.settle(payload('1000000'), req('400000'));
  assert.equal(s.success, true);
  const u = s.extensions?.upto as { refund: string; refundTx?: string; refundError?: string };
  assert.equal(u.refund, '600000');
  assert.equal(u.refundTx, undefined);
  assert.match(u.refundError!, /node down/);
});

test('client signs the maximum with the exact scheme; server prices as exact under the upto name', async () => {
  let seen: { scheme: string; amount: string } | undefined;
  const c = new UptoClient({ createPaymentPayload: async (_v: number, r: never) => { seen = r; return { x402Version: 2, payload: {} }; } });
  await c.createPaymentPayload(2, req('1000000'));
  assert.deepEqual([seen!.scheme, seen!.amount], ['exact', '1000000']);
  const s = uptoServer({ scheme: 'exact', parsePrice: () => 'p' });
  assert.equal(s.scheme, 'upto');
  assert.equal(s.parsePrice(), 'p');
});
