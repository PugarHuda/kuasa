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
  const noShock = { probability: 0, share: 0 };
  assert.equal(capitalRequirement({ ...book, claims: [] }, 10_000, noShock).solvencyRatio, null, 'no claims history and no shock: no tail to hold capital for');
  assert.ok(capitalRequirement({ ...book, claims: [] }).scr > 0, 'the common shock needs capital even without a claims history');
});

test('common shock: correlated full-limit claims fatten the tail; certain shock hitting every policy loses the whole exposure', async () => {
  const { capitalRequirement } = await import('../src/solvency.js');
  const E = 1_000_000n;
  const now = Date.now();
  const pol = (limit: bigint) => ({ limit, paidOut: 0n, premium: E, validUntilMs: BigInt(now + 86_400_000), status: 'Active' as const });
  const book = { pool: 1000n * E, now, policies: Array.from({ length: 20 }, () => pol(10n * E)), claims: [{ status: 'Paid' }] };
  const independent = capitalRequirement(book, 10_000, { probability: 0, share: 0 });
  const correlated = capitalRequirement(book, 10_000, { probability: 0.02, share: 0.5 });
  assert.ok(correlated.var995 > independent.var995, `${correlated.var995} > ${independent.var995}`);
  assert.equal(capitalRequirement(book, 1000, { probability: 1, share: 1 }).var995, 200, 'every policy claims its limit');
});

test('stress test: largest merchant fails and 2x frequency, each with the ratio after the loss', async () => {
  const { capitalRequirement, stressTest } = await import('../src/solvency.js');
  const E = 1_000_000n;
  const now = Date.now();
  const pol = (limit: bigint, paidOut: bigint, merchants?: string[], until = now + 86_400_000) => ({ limit, paidOut, premium: E, validUntilMs: BigInt(until), status: 'Active' as const, merchants });
  const book = { pool: 100n * E, now, policies: [pol(20n * E, 4n * E, ['shopA', 'shopB']), pol(10n * E, 0n, ['shopA']), pol(30n * E, 0n, ['shopB']), pol(50n * E, 0n, ['shopA'], now - 1)], claims: [{ status: 'Paid' }, { status: 'Paid' }] };
  const base = capitalRequirement(book);
  const [merchant, freq] = stressTest(book, base);
  assert.equal(merchant.name, 'largest merchant fails');
  assert.equal(merchant.merchant, 'shopB', 'shopB: 16 + 30 owed; shopA: 16 + 10 (the expired policy does not count)');
  assert.equal(merchant.loss, 46);
  assert.equal(merchant.solvencyRatio, Math.round(((100 - base.bestEstimate - 46) / base.scr) * 100) / 100);
  // lambda 2/4 = 0.5, severity 4/2 = 2: 2x frequency = 2 per live policy
  assert.equal(freq.name, '2x claim frequency');
  assert.equal(freq.loss, 6);
  assert.deepEqual(stressTest(book), stressTest(book, base), 'deterministic');
  assert.equal(stressTest({ ...book, policies: book.policies.map(({ merchants, ...p }) => p) })[0].loss, 0, 'no merchant data: nothing to stress');
});
