import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outsideAuthority, type Coverholder } from '../src/coverholder.js';

const c: Coverholder = { name: 'm', label: 'm', insurer: 'insurer', publicKey: '', merchants: ['shop'], maxOrder: '50000000', aggregate: '60000000', minRateBps: 100, commissionBps: 1500, until: '2027-01-01T00:00:00Z' };
const now = Date.parse('2026-12-05T00:00:00Z');
const t = { merchant: 'shop', amount: '24000000', premium: '360000' };

test('a coverholder binds only inside the authority it was granted', () => {
  assert.equal(outsideAuthority(c, t, 0n, now), null);
  assert.match(outsideAuthority(c, { ...t, merchant: 'other' }, 0n, now)!, /merchant/);
  assert.match(outsideAuthority(c, { ...t, amount: '51000000' }, 0n, now)!, /order above/);
  assert.match(outsideAuthority(c, { ...t, premium: '239999' }, 0n, now)!, /floor/); // 1% of 24 EUDemo is 0.24
  assert.equal(outsideAuthority(c, { ...t, premium: '240000' }, 0n, now), null);
  assert.match(outsideAuthority(c, t, 36_000_001n, now)!, /aggregate/);
  assert.match(outsideAuthority(c, t, 0n, Date.parse('2027-01-02T00:00:00Z'))!, /expired/);
});
