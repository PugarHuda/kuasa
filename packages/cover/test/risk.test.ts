import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bookFactor, expenseLoad, experienceBps, quote, type RiskInput } from '../src/index.js';

const EUR = 1_000_000n;
const base: RiskInput = {
  limit: 100n * EUR, days: 30,
  mandate: { maxPerOrder: 50n * EUR, categories: ['wine'], merchants: ['shop'] },
  provenAgeAndResidency: true, ownerKind: 'person', incidents: 0, receipts: 0,
};
const premium = (over: Partial<RiskInput>) => {
  const q = quote({ ...base, ...over });
  if ('refused' in q) throw new Error(q.refused);
  return q.premium;
};

test('golden case: 2% base x tightness 0.9 x allowlist 0.9 x wine 1.2 x proven 0.9', () => {
  const q = quote(base);
  assert.ok(!('refused' in q));
  assert.equal(q.premium, 1_749_600n);
  assert.deepEqual(q.factors.map((f) => [f.name, f.multiplier]), [
    ['base', 1], ['mandate tightness', 0.9], ['merchant allowlist', 0.9], ['category', 1.2], ['proven attributes', 0.9],
  ]);
  assert.ok(q.factors.every((f) => f.reason.length > 0), 'every factor explains itself');
});

test('pro-rata by days', () => {
  assert.equal(premium({ days: 15 }), 874_800n);
});

test('tighter mandates are cheaper, looser ones are not discounted', () => {
  assert.equal(premium({ mandate: { ...base.mandate, maxPerOrder: 25n * EUR } }), 1_555_200n); // x0.8
  assert.equal(premium({ mandate: { ...base.mandate, maxPerOrder: 80n * EUR } }), 1_944_000n); // x1.0
});

test('highest category risk applies; unknown categories are refused', () => {
  assert.equal(premium({ mandate: { ...base.mandate, categories: ['groceries', 'vape'] } }), 2_041_200n); // x1.4
  assert.deepEqual(quote({ ...base, mandate: { ...base.mandate, categories: ['weapons'] } }), { refused: 'unknown category: weapons' });
});

test('owner kind and history', () => {
  assert.equal(premium({ ownerKind: 'business' }), 1_487_160n); // x0.85
  assert.equal(premium({ incidents: 1 }), 2_187_000n); // x1.25
  assert.equal(premium({ receipts: 10 }), 1_457_942n); // credibility: 50/60 => x0.8333
  assert.equal(premium({ receipts: 1000 }), 1_224_720n); // floor x0.7
});

test('order top-up is max(1.5% of the order, 0.10)', () => {
  assert.equal(premium({ order: { amount: 60n * EUR } }), 900_000n);
  assert.equal(premium({ order: { amount: 1n * EUR } }), 100_000n);
});

test('rejects nonsense input', () => {
  assert.ok('refused' in quote({ ...base, limit: 0n }));
  assert.ok('refused' in quote({ ...base, days: 0 }));
});

test('prototype keys are not categories', () => {
  for (const c of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.deepEqual(quote({ ...base, mandate: { ...base.mandate, categories: [c] } }), { refused: `unknown category: ${c}` });
  }
});

test('spend surge: the window spend plus this order above twice the per-order cap raises per-order cover x1.25; with velocity at most x2', () => {
  const o = { order: { amount: 20_000_000n } }; // per-order cap 50: a surge is above 100
  assert.equal(premium({ ...o, recentSpend: 80_000_000n }), 300_000n, 'exactly 100: no surge');
  assert.equal(premium({ ...o, recentSpend: 80_000_001n }), 375_000n, 'above 100: x1.25');
  assert.equal(premium({ ...o, recentSpend: 81_000_000n, recentOrders: 12 }), 600_000n, 'velocity x2 and surge: capped at x2');
});

test('portable reputation (ERC-8004): other insurers\' outcomes price the cover once there are 3 or more (70 neutral, x0.85..x1.3)', () => {
  const f = (count: number, average: number) => { const q = quote({ ...base, externalReputation: { count, average } }); return 'refused' in q ? null : q.factors.find((x) => x.name === 'portable reputation (ERC-8004)')?.multiplier; };
  assert.equal(f(2, 10), undefined, 'too few outcomes');
  assert.equal(f(13, 53), 1.17);
  assert.equal(f(5, 100), 0.85);
  assert.equal(f(5, 0), 1.3);
  assert.equal(f(5, 70), undefined, 'neutral');
});

test('experience rating (Buhlmann credibility): 50*(1+claims)/(orders+50), x0.7..x2', () => {
  assert.equal(experienceBps(0, 0), 10_000n, 'new agent: neutral');
  assert.equal(experienceBps(50, 1), 10_000n, 'a claim on 2% of orders is the prior');
  assert.equal(experienceBps(10, 1), 16_666n, 'few orders: a claim weighs a lot');
  assert.equal(experienceBps(1, 1), 19_607n);
  assert.equal(experienceBps(9, 9), 20_000n, 'cap');
  assert.equal(experienceBps(500, 0), 7_000n, 'floor');
  assert.equal(experienceBps(10_000, 1), 10_000n, 'receipts cannot dilute a paid claim into a discount');
  assert.equal(premium({ paidClaims: 9 }), 3_499_200n);
  const q = quote({ ...base, paidClaims: 1, receipts: 10 });
  assert.ok(!('refused' in q) && q.factors.some((f) => f.name === 'experience (credibility)' && f.multiplier === 1.6666));
});

test('roadmap factors: an operator bond lowers the period premium; order velocity raises per-order cover', () => {
  const plain = quote({ ...base });
  const bonded = quote({ ...base, bonded: true });
  assert.ok(!('refused' in plain) && !('refused' in bonded));
  assert.ok(bonded.premium < plain.premium);
  assert.ok(bonded.factors.some((f) => f.name === 'operator bond'));
  const calm = quote({ ...base, order: { amount: 20_000_000n }, recentOrders: 2 });
  const fast = quote({ ...base, order: { amount: 20_000_000n }, recentOrders: 5 });
  assert.ok(!('refused' in calm) && !('refused' in fast));
  assert.equal(calm.premium, 300_000n);
  assert.equal(fast.premium, 525_000n, '1.5% x (1 + 0.25 x 3)');
  const loop = quote({ ...base, order: { amount: 20_000_000n }, recentOrders: 12 });
  assert.ok(!('refused' in loop));
  assert.equal(loop.premium, 600_000n, 'capped at x2');
});

test('book experience: credibility-weighted, capped at x1.25, neutral with no book', () => {
  assert.equal(bookFactor({ exposure: 0n, paid: 0n, claims: 0, premiums: 0n }).bps, 10_000n);
  // the real testnet book on 7 Dec: 34 EUDemo paid on ~336 EUDemo-days, 5.14 in premiums
  const real = bookFactor({ exposure: 336n * EUR, paid: 34n * EUR, claims: 17, premiums: 5_144_949n });
  assert.ok(real.indicatedBps > 12_500n, 'the demo book indicates more than the cap');
  assert.equal(real.bps, 12_500n);
  assert.ok(real.lossRatio! > 6);
  // a large clean book earns at most x0.9
  assert.equal(bookFactor({ exposure: 1_000_000n * EUR, paid: 0n, claims: 0, premiums: 20_000n * EUR }).bps, 9_000n);
  // a book that pays exactly the prior is neutral
  assert.equal(bookFactor({ exposure: 30_000n * EUR, paid: 20n * EUR, claims: 4, premiums: 30n * EUR }).bps, 10_000n);
  // the factor reaches the quote with its numbers
  const q = quote({ ...base, book: { exposure: 336n * EUR, paid: 34n * EUR, claims: 17, premiums: 5_144_949n } });
  assert.ok(!('refused' in q) && q.factors.some((f) => f.name === "Kuasa's claims book" && f.multiplier === 1.25));
});

test('expense load: chain euro price of energy, rounded up', () => {
  assert.equal(expenseLoad({ numerator: 1n, denominator: 50_000n }), 56_000n); // 2,800 NRG at 1 EUR / 50,000 NRG = 0.056
  assert.equal(expenseLoad({ numerator: 1n, denominator: 3n }, 1n), 333_334n);
});

