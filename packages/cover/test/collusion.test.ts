import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectCollusion, type PastClaim } from '../src/index.js';

const H = 3_600_000;
const DAY = 24 * H;
const dup = (merchant: string, paidAt: number, over: Partial<PastClaim> = {}): PastClaim =>
  ({ agentPayer: 'agent', merchant, kind: 'AgentMistake', paidAt, amount: 10n, ...over });

test('no claims, one coincidental duplicate, two duplicates at one shop: not flagged', () => {
  assert.deepEqual(detectCollusion([]), { flagged: false, pairs: [], reasons: [] });
  assert.equal(detectCollusion([dup('shop', 0)]).flagged, false);
  assert.equal(detectCollusion([dup('shop', 0), dup('shop', H)]).flagged, false);
});

test('one merchant takes most of an agent\'s duplicates: that pair is flagged', () => {
  const r = detectCollusion([dup('shop', 0), dup('shop', 30 * DAY), dup('shop', 60 * DAY), dup('other', 90 * DAY)]);
  assert.equal(r.flagged, true);
  assert.equal(r.pairs.length, 1);
  assert.deepEqual([r.pairs[0]!.merchant, r.pairs[0]!.claims, r.pairs[0]!.share], ['shop', 3, 0.75]);
  assert.match(r.reasons[0]!, /3 of 4 paid duplicate claims/);
});

test('duplicates spread across many merchants over time: not flagged', () => {
  const claims = Array.from({ length: 10 }, (_, i) => dup(`m${i}`, i * 10 * DAY));
  assert.equal(detectCollusion(claims).flagged, false);
});

test('a burst on one pair is flagged even when the share is low', () => {
  const spread = Array.from({ length: 10 }, (_, i) => dup(`m${i}`, i * 10 * DAY));
  const r = detectCollusion([...spread, dup('shop', 200 * DAY), dup('shop', 200 * DAY + 5 * H), dup('shop', 200 * DAY + 20 * H)]);
  assert.equal(r.pairs.length, 1);
  assert.match(r.reasons.join(), /3 duplicate claims of agent at shop within 24 h/);
  // the same three spread over weeks: no burst, and 3 of 13 is no concentration
  assert.equal(detectCollusion([...spread, dup('shop', 200 * DAY), dup('shop', 220 * DAY), dup('shop', 240 * DAY)]).flagged, false);
});

test('a duplicate also refunded by the merchant (double recovery) is flagged', () => {
  const r = detectCollusion([dup('shop', 0, { refundedByMerchant: true })]);
  assert.equal(r.flagged, true);
  assert.match(r.reasons[0]!, /double recovery/);
});

test('only duplicate-order claims count; agents are separated', () => {
  const r = detectCollusion([
    dup('shop', 0, { kind: 'WrongItem', refundedByMerchant: true }),
    dup('shop', 0, { reason: 'AM20', refundedByMerchant: true }),
    dup('shop', 0, { agentPayer: 'a1' }), dup('shop', H, { agentPayer: 'a2' }), dup('shop', 2 * H, { agentPayer: 'a3' }),
  ]);
  assert.equal(r.flagged, false);
});
