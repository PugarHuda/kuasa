import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inclusionProof, reservesRoot, verifyInclusion } from '../src/reserves.js';

const E = 1_000_000n;
const ledger = [
  { provider: 'insurer', balance: 70n * E }, { provider: 'lp1', balance: 20n * E }, { provider: 'lp2', balance: 5n * E },
  { provider: 'juror', balance: 5n * E }, { provider: 'lp3', balance: 0n },
];

test('Merkle sum tree: root total is the sum of balances, every provider proves its balance is in it', () => {
  const root = reservesRoot(ledger);
  assert.equal(root.sum, 100n * E);
  assert.deepEqual(reservesRoot([...ledger].reverse()), root, 'order of the ledger does not matter');
  for (const e of ledger) {
    const p = inclusionProof(ledger, e.provider);
    assert.deepEqual(p.leaf, e);
    assert.ok(verifyInclusion(p, root), e.provider);
  }
  const p = inclusionProof(ledger, 'lp1');
  assert.equal(verifyInclusion({ ...p, leaf: { ...p.leaf, balance: 21n * E } }, root), false, 'a different balance fails');
  assert.equal(verifyInclusion({ ...p, path: p.path.map((n, i) => (i === 0 ? { ...n, sum: n.sum - 1n } : n)) }, root), false, 'a sibling sum cannot be shaved');
  assert.equal(verifyInclusion(p, reservesRoot(ledger.slice(1))), false, 'another ledger');
  assert.ok(verifyInclusion(inclusionProof([ledger[0]], 'insurer'), reservesRoot([ledger[0]])), 'a single provider is its own root');
  assert.equal(reservesRoot([]).sum, 0n);
  assert.throws(() => inclusionProof(ledger, 'nobody'), /not in the ledger/);
  assert.throws(() => reservesRoot([{ provider: 'x', balance: -1n }]), /negative/);
});
