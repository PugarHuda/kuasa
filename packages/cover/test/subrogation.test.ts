import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subrogationDemand, settleSubrogation, recoveryRate } from '../src/index.js';

const DAY = 24 * 3_600_000;
const input = { claimId: 7n, order: 'o1', merchant: 'shop', paid: 5_000_000n, paidAt: 1_000 };

test('demand: deterministic id, 7-day due date, status over time', async () => {
  const d = await subrogationDemand(input);
  assert.match(d.id, /^[0-9a-f]{64}$/);
  assert.equal(d.id, (await subrogationDemand({ ...input, claimId: '7' })).id, 'same fields, same id');
  assert.notEqual(d.id, (await subrogationDemand({ ...input, paid: 5_000_001n })).id);
  assert.deepEqual([d.reason, d.claimId, d.dueAt], ['WI10', '7', 1_000 + 7 * DAY]);
  assert.equal(settleSubrogation(d, undefined, d.dueAt), 'open');
  assert.equal(settleSubrogation(d, undefined, d.dueAt + 1), 'overdue');
  assert.equal(settleSubrogation(d, 'tx', d.dueAt + 1), 'recovered');
});

test('recoveryRate by amount over resolved demands', () => {
  assert.equal(recoveryRate([]), 0);
  assert.equal(recoveryRate([{ paid: 3n, status: 'recovered' }, { paid: 1n, status: 'overdue' }, { paid: 100n, status: 'open' }]), 0.75);
});
