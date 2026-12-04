import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slaReport, slaCredit, type SlaClaim } from '../src/index.js';

const H = 3_600_000;
const DAY = 24 * H;

test('percentiles over paid claims, open overdue counted, rejected ignored', () => {
  const claims: SlaClaim[] = [
    { id: 'a', kind: 'AgentMistake', filedAt: 0, paidAt: 1 * H },
    { id: 'b', kind: 'WrongItem', filedAt: 0, paidAt: 2 * H },
    { id: 'c', kind: 'WrongItem', filedAt: 0, paidAt: 30 * H },
    { id: 'd', kind: 'MerchantLoss', filedAt: 0 }, // open, 48 h old at now
    { id: 'e', kind: 'AgentMistake', filedAt: 40 * H }, // open, 8 h old
    { id: 'f', kind: 'AgentMistake', filedAt: 0, decidedAt: 1 * H }, // rejected
  ];
  const r = slaReport(claims, 48 * H);
  assert.deepEqual([r.paid, r.p50Ms, r.p95Ms, r.maxMs, r.openOverdue], [3, 2 * H, 30 * H, 30 * H, 1]);
  assert.deepEqual(r.slaBreaches.map((b) => [b.id, b.paid, b.elapsedMs]), [['c', true, 30 * H], ['d', false, 48 * H]]);
  assert.deepEqual(slaReport([], 0), { paid: 0, p50Ms: null, p95Ms: null, maxMs: null, openOverdue: 0, slaBreaches: [] });
});

test('credit: 10% per started day past target, capped at the premium', () => {
  assert.equal(slaCredit(1_000n, DAY), 0n, 'on time');
  assert.equal(slaCredit(1_000n, DAY + 1), 100n, 'a started day');
  assert.equal(slaCredit(1_000n, 3 * DAY), 200n);
  assert.equal(slaCredit(1_000n, 30 * DAY), 1_000n, 'cap');
  assert.equal(slaCredit(1_000n, 2 * H, H), 100n, 'custom target');
});
