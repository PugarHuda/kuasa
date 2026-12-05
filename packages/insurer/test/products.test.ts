import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { productsFor, type Product } from '../src/service.js';

const all = JSON.parse(readFileSync(new URL('../products.json', import.meta.url), 'utf8')) as Product[];

test('each insurer writes its own products at its own rates from the one pinned file', () => {
  const cover = productsFor(all, 'insurer'), re = productsFor(all, 'insurer2');
  assert.deepEqual(cover.map((p) => p.id), ['standard', 'duplicates', 'merchant']);
  assert.deepEqual(re.map((p) => p.id), ['standard', 'duplicates']);
  assert.equal(cover.find((p) => p.id === 'duplicates')!.rateBps, 6000);
  assert.equal(re.find((p) => p.id === 'duplicates')!.rateBps, 5000);
  assert.equal(all.find((p) => p.id === 'duplicates')!.rateBps, 6000, 'the shared list is not mutated');
});
