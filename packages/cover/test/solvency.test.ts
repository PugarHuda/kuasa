import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solvency } from '../src/solvency.js';

const EUR = 1_000_000n;
const pol = (limit: bigint, paidOut: bigint, premium: bigint, until: number, status: 'Active' | 'Cancelled' = 'Active') => ({ limit, paidOut, premium, validUntilMs: BigInt(until), status });

test('exposure counts only live policies; the ratio says whether the pool can pay every live limit', () => {
  const s = solvency({
    pool: 150n * EUR, now: 1000,
    policies: [pol(100n * EUR, 23n * EUR, 2n * EUR, 2000), pol(50n * EUR, 0n, 1n * EUR, 500), pol(80n * EUR, 0n, 1n * EUR, 2000, 'Cancelled')],
    claims: [{ status: 'Approved' }, { status: 'Paid' }, { status: 'Filed' }],
  });
  assert.equal(s.exposure, 77n * EUR);
  assert.equal(s.livePolicies, 1);
  assert.equal(s.premiums, 4n * EUR);
  assert.equal(s.paidOut, 23n * EUR);
  assert.equal(s.openClaims, 2);
  assert.equal(s.coverage, 1.948);
  assert.equal(s.solvent, true);
  assert.equal(solvency({ pool: 10n * EUR, now: 1000, policies: [pol(100n * EUR, 0n, 0n, 2000)], claims: [] }).solvent, false);
  assert.equal(solvency({ pool: 0n, now: 0, policies: [], claims: [] }).coverage, null);
});

test('capital requirement: VaR 99.5% from own history, capped by the cover each live policy still owes', async () => {
  const { capitalRequirement } = await import('../src/solvency.js');
  const E = 1_000_000n;
  const pol = (limit: bigint, paidOut: bigint) => ({ limit, paidOut, premium: E, validUntilMs: BigInt(Date.now() + 86_400_000), status: 'Active' as const });
  const book = { pool: 100n * E, now: Date.now(), policies: [pol(50n * E, 4n * E), pol(10n * E, 0n), pol(10n * E, 0n), pol(10n * E, 0n)], claims: [{ status: 'Approved' }, { status: 'Approved' }, { status: 'Rejected' }] };
  const c = capitalRequirement(book);
  assert.equal(c.claimsPerPolicy, 0.5);
  assert.equal(c.meanPayout, 2);
  assert.ok(c.var995 > c.bestEstimate && c.var995 <= 76, 'tail above the mean, never above what is owed');
  assert.ok(c.solvencyRatio! > 1, 'a pool larger than the exposure is covered');
  assert.deepEqual(capitalRequirement(book), c, 'seeded: the same book gives the same figures');
  assert.equal(capitalRequirement({ ...book, claims: [] }).solvencyRatio, null, 'no claims history: no tail to hold capital for');
});
