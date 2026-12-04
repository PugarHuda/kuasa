import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bordereau } from '../src/reinsurance.js';

const t = { quotaBps: 2000n, commissionBps: 2500n, firstPolicyId: 10n };
const E = 1_000_000n;

test('quota share: 20% of treaty premium less 25% commission, less 20% of treaty claims; earlier policies and settlements excluded', () => {
  const book = {
    policies: [{ policyId: 9n, premium: 100n * E }, { policyId: 10n, premium: 10n * E }, { policyId: 11n, premium: 6n * E }, { policyId: 12n }],
    claims: [{ claimId: '3', policyId: 9n }, { claimId: '4', policyId: 11n }],
    payouts: [{ claimId: '3', amount: 50n * E, tx: 'a' }, { claimId: '4', amount: 2n * E, tx: 'b' }],
  };
  const b = bordereau(book, [], t);
  assert.equal(b.premium, 16n * E, 'policy 9 is before the treaty; policy 12 has no premium');
  assert.equal(b.cededPremium, 3_200_000n);
  assert.equal(b.commission, 800_000n);
  assert.equal(b.recoveries, 400_000n, 'only the claim on a treaty policy');
  assert.equal(b.net, 2_000_000n, 'the cedent owes the reinsurer');
  assert.equal(bordereau(book, [{ net: 1_500_000n }], t).due, 500_000n, 'what earlier settlements moved is not owed again');
  const loss = { ...book, payouts: [...book.payouts, { claimId: '5', amount: 40n * E, tx: 'c' }], claims: [...book.claims, { claimId: '5', policyId: 10n }] };
  assert.equal(bordereau(loss, [{ net: 2_000_000n }], t).due, -8_000_000n, 'a large claim: the reinsurer pays its 20%');
  const returned = { ...book, policies: [...book.policies.slice(0, 2), { policyId: 11n, premium: 6n * E, giveback: { amount: 1n * E, tx: 'g' } }], refunds: [{ policyId: 10n, amount: 5n * E, tx: 'r' }, { policyId: 9n, amount: 9n * E, tx: 's' }, { policyId: 10n, amount: 1n * E }] };
  assert.equal(bordereau(returned, [], t).premium, 10n * E, 'refunds and givebacks paid on treaty policies are not ceded; unsent ones and earlier policies do not count');
});
