import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MERCHANT_MULTIPLIER_MAX, MERCHANT_MULTIPLIER_MIN, merchantRisk } from '../src/index.js';

const none = { orders: 0, disputes: 0, refunds: 0, wrongItemClaimsPaid: 0 };

test('a brand-new merchant (zero orders) is exactly neutral', () => {
  const r = merchantRisk(none);
  assert.ok(Math.abs(r.multiplier - 1) < 1e-9);
  assert.ok(Math.abs(r.score - 0.5) < 1e-9);
  assert.match(r.reasons.join(), /only 0 order/);
});

test('one dispute on a few orders moves the price only a little', () => {
  const r = merchantRisk({ ...none, orders: 2, disputes: 1 });
  assert.ok(r.multiplier > 1 && r.multiplier < 1.5, String(r.multiplier));
});

test('a long clean record earns the floor', () => {
  const r = merchantRisk({ ...none, orders: 1000 });
  assert.equal(r.multiplier, MERCHANT_MULTIPLIER_MIN);
  assert.ok(r.score < 0.2);
  assert.match(r.reasons.join(), /clean record over 1000/);
});

test('paid wrong-item claims drive the score up, capped, with a reason', () => {
  const r = merchantRisk({ ...none, orders: 100, wrongItemClaimsPaid: 10 });
  assert.equal(r.multiplier, MERCHANT_MULTIPLIER_MAX);
  assert.ok(r.score > 0.8);
  assert.match(r.reasons.join(), /wrongItem rate 10\/100/);
});

test('wrong items weigh more than refunds at the same rate over prior', () => {
  const refunds = merchantRisk({ ...none, orders: 500, refunds: 60 }); // 4x the 3% prior
  const wrong = merchantRisk({ ...none, orders: 500, wrongItemClaimsPaid: 10 }); // 4x the 0.5% prior
  assert.ok(wrong.score > refunds.score);
});

test('events beyond orders and bad counts are tolerated', () => {
  assert.deepEqual(merchantRisk({ ...none, orders: 0, disputes: 3 }), merchantRisk({ ...none, orders: 3, disputes: 3 }));
  assert.deepEqual(merchantRisk({ orders: -1, disputes: Number.NaN, refunds: -2, wrongItemClaimsPaid: 0 }), merchantRisk(none));
});
