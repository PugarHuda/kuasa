import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContractAddress, VerifiablePresentation } from '@concordium/web-sdk';
import { recordRanges, recordStatement, recordStatementOk } from '../src/record-proof.js';

const REG = ContractAddress.create(99999n, 0n);
const U64_MAX = 2n ** 64n - 1n;
// what a statement looks like after the presentation's JSON round trip (json-bigint: every number a bigint)
const roundTrip = (s: unknown) => (VerifiablePresentation.fromString(new VerifiablePresentation({} as never, {} as never, [] as never, [{ s }] as never).toString()).verifiableCredential as unknown as { s: unknown[] }[])[0].s;

test('an ask becomes u64 range statements, upper bound exclusive', () => {
  const s = recordStatement(REG, { maxClaimsPaid: 0, minLimit: 50_000_000n });
  assert.deepEqual(s, [
    { type: 'AttributeInRange', attributeTag: 'claimsPaid', lower: 0n, upper: 1n },
    { type: 'AttributeInRange', attributeTag: 'limit', lower: 50_000_000n, upper: U64_MAX },
  ]);
  assert.deepEqual(recordRanges({ maxClaimsPaid: 2 }), [{ attributeTag: 'claimsPaid', lower: 0n, upper: 3n }]);
  assert.throws(() => recordRanges({}), /ask for/);
  assert.throws(() => recordRanges({ maxClaimsPaid: -1 }), /non-negative/);
  assert.throws(() => recordRanges({ maxClaimsPaid: 0.5 }), /non-negative/);
  assert.throws(() => recordRanges({ minLimit: 5 as unknown as bigint }), /u64/);
  assert.throws(() => recordRanges({ minLimit: U64_MAX }), /u64/);
});

test('the seller accepts exactly its own ask, nothing weaker and nothing extra', () => {
  const ask = { maxClaimsPaid: 0, minLimit: 50_000_000n };
  const s = roundTrip(recordStatement(REG, ask));
  assert.equal(recordStatementOk(s, ask), true);
  assert.equal(recordStatementOk([...s].reverse(), ask), true, 'order does not matter');
  assert.equal(recordStatementOk(roundTrip(recordStatement(REG, { maxClaimsPaid: 1, minLimit: 50_000_000n })), ask), false, 'more claims allowed');
  assert.equal(recordStatementOk(roundTrip(recordStatement(REG, { maxClaimsPaid: 0, minLimit: 49_999_999n })), ask), false, 'lower limit');
  assert.equal(recordStatementOk(roundTrip(recordStatement(REG, { maxClaimsPaid: 0 })), ask), false, 'limit check missing');
  assert.equal(recordStatementOk([...s, { type: 'RevealAttribute', attributeTag: 'ordersCovered' }], ask), false, 'extra statement');
  assert.equal(recordStatementOk([s[0], { ...(s[1] as object), type: 'AttributeNotInSet' }], ask), false, 'wrong statement type');
  assert.equal(recordStatementOk([s[0], { ...(s[1] as object), attributeTag: 'ordersCovered' }], ask), false, 'wrong attribute');
  assert.equal(recordStatementOk(s, { maxClaimsPaid: 0 }), false, 'a different ask');
});
