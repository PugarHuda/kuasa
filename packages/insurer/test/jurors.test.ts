import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawJurors } from '../src/jurors.js';

const E = 1_000_000n;
const cands = [{ id: 'whale', stake: 90n * E }, { id: 'a', stake: 5n * E }, { id: 'b', stake: 5n * E }, { id: 'zero', stake: 0n }];

test('juror draw: deterministic from the seed, distinct, stake-weighted, never an unstaked candidate', () => {
  const d = drawJurors(cands, 2, 'claim-7:abcd');
  assert.equal(d.length, 2);
  assert.equal(new Set(d).size, 2);
  assert.deepEqual(drawJurors([...cands].reverse(), 2, 'claim-7:abcd'), d, 'same seed, same panel, whatever the order');
  assert.deepEqual(drawJurors(cands, 5, 'x').sort(), ['a', 'b', 'whale'], 'fewer staked candidates than seats: all of them, never the unstaked one');
  // stake weighting: over 2000 seeds the 90% whale is drawn first about 90% of the time
  let whale = 0;
  for (let i = 0; i < 2000; i++) if (drawJurors(cands, 1, `seed-${i}`)[0] === 'whale') whale++;
  assert.ok(whale > 1700 && whale < 1900, `whale first in ${whale}/2000`);
  assert.deepEqual(drawJurors([], 3, 's'), []);
  assert.throws(() => drawJurors([{ id: 'a', stake: 1n }, { id: 'a', stake: 2n }], 1, 's'), /duplicate/);
});
