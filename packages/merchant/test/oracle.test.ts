import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SettlementOracle } from '../src/oracle.js';

const TX = 'a'.repeat(64), REQ = { payTo: 'SHOP', amount: '2000000', asset: 'EUDemo' };

function harness(pay: (tx: string) => Promise<{ from: string; to: string; amount: bigint; at: number } | null>) {
  let now = 1_000_000;
  const filed: unknown[] = [], published: string[] = [];
  const o = new SettlementOracle({
    now: () => now, oracle: 'ORACLE', payment: pay,
    policyOf: async (p) => (p === 'AGENT' ? { book: '13304', policyId: 7n } : null),
    file: async (book, p) => { filed.push({ book, ...p }); return { hash: 'h', id: 3n }; },
    publish: (sha) => published.push(sha), save: () => {},
  });
  return { o, filed, published, later: (ms: number) => { now += ms; } };
}

test('a failed settle whose payment did reach the chain becomes an oracle claim, after the grace period', async () => {
  const t = harness(async () => ({ from: 'AGENT', to: 'SHOP', amount: 2_000_000n, at: 999_000 }));
  t.o.onSettle({ success: true, transaction: TX, payer: 'AGENT' }, REQ); // settled: nothing to attest
  t.o.onSettle({ success: false, transaction: '', payer: 'AGENT' }, REQ); // nothing broadcast: nothing lost
  t.o.onSettle({ success: false, transaction: TX, payer: 'AGENT', errorReason: 'finalization_failed' }, REQ);
  t.o.onSettle({ success: false, transaction: TX, payer: 'AGENT' }, REQ); // the same failure twice: kept once
  assert.equal(t.o.queue.length, 1);
  await t.o.sweep();
  assert.equal(t.filed.length, 0, 'not before the grace period');
  t.later(61_000);
  await t.o.sweep();
  assert.deepEqual(t.filed, [{ book: '13304', policyId: 7n, amount: 2_000_000n, event: TX, atMs: 999_000, evidence: t.published[0] }]);
  assert.equal(t.o.queue[0].claim, '13304:3');
  await t.o.sweep();
  assert.equal(t.filed.length, 1, 'filed once');
});

test('no payment on-chain, someone else\'s payment, or no cover: nothing is filed', async () => {
  for (const [pay, payer] of [[null, 'AGENT'], [{ from: 'OTHER', to: 'SHOP', amount: 2_000_000n, at: 1 }, 'AGENT'], [{ from: 'NOBODY', to: 'SHOP', amount: 2_000_000n, at: 1 }, 'NOBODY']] as const) {
    const t = harness(async () => pay);
    t.o.onSettle({ success: false, transaction: TX, payer }, REQ);
    t.later(61_000);
    await t.o.sweep();
    assert.equal(t.filed.length, 0);
    assert.ok(t.o.queue[0].done);
  }
});

test('a node that cannot tell yet is asked again at the next sweep', async () => {
  let up = false;
  const t = harness(async () => { if (!up) throw new Error('unavailable'); return { from: 'AGENT', to: 'SHOP', amount: 2_000_000n, at: 1 }; });
  t.o.onSettle({ success: false, transaction: TX, payer: 'AGENT' }, REQ);
  t.later(61_000);
  await t.o.sweep();
  assert.equal(t.o.queue[0].done, undefined);
  up = true;
  await t.o.sweep();
  assert.equal(t.filed.length, 1);
});
