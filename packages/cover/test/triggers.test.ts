import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overspend, priceSpike, nonDelivery, type SeenReceipt } from '../src/index.js';

const H = 3_600_000;
const DAY = 24 * H;
const r = (order: string, at: number, amount: bigint, over: Partial<SeenReceipt> = {}): SeenReceipt =>
  ({ owner: 'alice', mandateId: 'm1', order, paymentTx: `p-${order}`, amount, at, receiptTx: `r-${order}`, sender: 'shop', ...over });

test('overspend: rolling-window sum over the cap, per owner and mandate, orders used once', () => {
  const caps = new Map([['m1', 100n]]);
  const seen = [r('a', 0, 60n), r('b', 2 * H, 30n), r('c', 3 * H, 20n), r('d', 4 * H, 50n), r('x', 0, 500n, { mandateId: 'm2' }), r('y', 0, 90n, { owner: 'bob' })];
  const d = overspend(seen, caps);
  assert.deepEqual(d.map((x) => [x.orders, x.amount, x.reason]), [[['a', 'b', 'c'], 110n, 'AM30']], 'd starts a fresh window; m2 has no cap; bob is under');
  assert.deepEqual(overspend([r('a', 0, 60n), r('b', DAY + 1, 60n)], caps), [], 'outside the window');
});

test('priceSpike: > k x median of prior same-merchant same-mandate orders, needs 3 prior', () => {
  const seen = [r('a', 0, 10n), r('b', 1, 12n), r('spikeEarly', 2, 100n), r('c', 3, 11n), r('big', 4, 40n), r('ok', 5, 33n), r('other', 6, 1000n, { sender: 'shop2' })];
  const d = priceSpike(seen);
  assert.deepEqual(d.map((x) => [x.orders[0], x.merchant, x.reason]), [['big', 'shop', 'AM40']], 'median of a,b,spikeEarly,c is 11.5 -> 11; 40 > 33 >= 33');
  assert.deepEqual(priceSpike(seen, 2).map((x) => x.orders[0]), ['big', 'ok']);
});

test('nonDelivery: missing or late delivery after the deadline', () => {
  const seen = [r('a', 0, 10n), r('b', 0, 10n), r('c', 0, 10n), r('d', 5 * DAY, 10n)];
  const delivered = new Map([['a', 2 * DAY], ['c', 8 * DAY]]);
  const d = nonDelivery(seen, delivered, 8 * DAY);
  assert.deepEqual(d.map((x) => [x.orders[0], x.detail, x.reason]), [['b', 'no delivery by the deadline', 'ND10'], ['c', 'delivered after the deadline', 'ND10']], 'd is not yet due');
  assert.deepEqual(nonDelivery(seen, delivered, 7 * DAY), [], 'deadline not passed');
});
