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

test('earned premium: ceded pro rata over each policy validity, cancelled policies earn only what they kept, IBNR on live policies', () => {
  const day = 86_400_000;
  const book = {
    policies: [
      { policyId: 10n, premium: 30n * E, from: 0, until: 30 * day }, // live, a third through at day 10
      { policyId: 11n, premium: 10n * E, from: 0, until: 5 * day }, // expired: fully earned
      { policyId: 12n, premium: 20n * E, from: 0, until: 20 * day }, // cancelled at day 4: 16 refunded
      { policyId: 13n, premium: 8n * E, from: 20 * day, until: 40 * day }, // not started
    ],
    refunds: [{ policyId: 12n, amount: 16n * E, tx: 'r' }],
    claims: [{ claimId: '1', policyId: 10n }], payouts: [{ claimId: '1', amount: 5n * E, tx: 'p' }],
  };
  const b = bordereau(book, [], t, 10 * day);
  assert.equal(b.premium, 52n * E, 'written net of refunds');
  assert.equal(b.earned, 24n * E, '10 + 10 + 4 (the cancelled policy keeps only 4) + 0');
  assert.equal(b.ibnr, 1_000_000n, '10% of the 10 earned on the live policy (the cancelled one is not live)');
  assert.equal(b.cededPremium, 4_800_000n, '20% of earned, not of written');
  assert.equal(b.commission, 1_200_000n);
  assert.equal(b.recoveries, 1_000_000n, 'recoveries unchanged: 20% of paid claims');
  assert.equal(b.net, 2_600_000n);
  const end = bordereau(book, [], t, 40 * day);
  assert.equal(end.earned, end.premium, 'everything is earned once every policy has ended');
  assert.equal(end.ibnr, 0n);
});
