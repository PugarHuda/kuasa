import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CapitalLedger } from '../src/capital.js';

const EUR = 1_000_000n;

test('capital providers share premiums and losses pro rata, and cannot withdraw below live exposure at once', () => {
  const l = new CapitalLedger();
  l.deposit('insurer', 75n * EUR, 'tx-a');
  l.deposit('lp', 25n * EUR, 'tx-b');
  assert.throws(() => l.deposit('lp', 1n, 'tx-b'), /already recorded/);
  l.onPremium(4n * EUR); // 3 / 1
  l.onPayout(8n * EUR); // 6 / 2
  const b = Object.fromEntries(l.balances().map((x) => [x.provider, x]));
  assert.equal(b.insurer.balance, 72n * EUR);
  assert.equal(b.lp.balance, 24n * EUR);
  assert.equal(b.lp.premiums, 1n * EUR);
  assert.equal(b.lp.losses, 2n * EUR);
  // pool 96, exposure 80: at most 16 can leave
  assert.deepEqual(l.withdraw('lp', 20n * EUR, { pool: 96n * EUR, exposure: 80n * EUR }), { queued: true, position: 1 }); // queued, not paid
  l.cancelQueued('lp');
  assert.throws(() => l.withdraw('lp', 30n * EUR, { pool: 200n * EUR, exposure: 0n }), /balance/);
  l.withdraw('lp', 10n * EUR, { pool: 96n * EUR, exposure: 80n * EUR });
  assert.equal(l.balances().find((x) => x.provider === 'lp')!.balance, 14n * EUR);
  const snap = new CapitalLedger(l.snapshot());
  assert.deepEqual(snap.balances(), l.balances(), 'round-trips');
});

test('new capital is locked up before it can leave, and a failed payment rolls a withdrawal back', () => {
  const l = new CapitalLedger();
  const day = 86_400_000;
  l.deposit('lp', 30n * EUR, 'tx-1', 0);
  const pool = { pool: 100n * EUR, exposure: 0n };
  assert.throws(() => l.withdraw('lp', 1n * EUR, pool, day, 7 * day), /locked/);
  l.withdraw('lp', 10n * EUR, pool, 8 * day, 7 * day);
  l.unwithdraw('lp', 10n * EUR);
  assert.equal(l.balances()[0].balance, 30n * EUR, 'rolled back');
});

test('capital memo: only transfers marked "kuasa capital" are deposits', async () => {
  const { isCapitalMemo } = await import('../src/capital.js');
  assert.equal(isCapitalMemo('6d6b75617361206361706974616c'), true);
  assert.equal(isCapitalMemo('78186b7561736120636f76657220706f6f6c206361706974616c'), false, 'a different text');
  assert.equal(isCapitalMemo(undefined), false);
});

test('a transaction reserved as a premium can never become a capital deposit', () => {
  const l = new CapitalLedger();
  l.reserve('premium-tx');
  assert.throws(() => l.deposit('lp', 5n * 1_000_000n, 'premium-tx'), /already recorded/);
  assert.equal(new CapitalLedger(l.snapshot()).snapshot().txs.includes('premium-tx'), true, 'persisted');
});

test('junior tranche: claim losses hit class capital, then junior, then senior; refunds are shared; junior earns 1.5x', async () => {
  const { capitalClassOf } = await import('../src/capital.js');
  const memo = (t: string) => Buffer.from([0x60 + t.length, ...Buffer.from(t)]).toString('hex');
  assert.equal(capitalClassOf(memo('kuasa capital:junior')), 'JR');
  const l = new CapitalLedger();
  l.deposit('senior', 80n * EUR, 'a');
  l.deposit('junior', 10n * EUR, 'b', 0, 'JR');
  l.deposit('wi', 5n * EUR, 'c', 0, 'WI');
  l.onPayout(12n * EUR, 'WI', true); // WI 5, then junior 7
  let b = Object.fromEntries(l.balances().map((x) => [x.provider, x]));
  assert.deepEqual([b.wi.losses, b.junior.losses, b.senior.losses], [5n * EUR, 7n * EUR, 0n]);
  l.onPayout(6n * EUR, 'AM', true); // junior has 3 left, senior takes the other 3
  b = Object.fromEntries(l.balances().map((x) => [x.provider, x]));
  assert.deepEqual([b.junior.balance, b.senior.losses], [0n, 3n * EUR]);
  l.onPayout(1n * EUR); // a refund: not a loss layer, shared by whoever has a balance
  b = Object.fromEntries(l.balances().map((x) => [x.provider, x]));
  assert.equal(b.senior.losses, 4n * EUR);
  const p = new CapitalLedger();
  p.deposit('senior', 20n * EUR, 'a');
  p.deposit('junior', 20n * EUR, 'b', 0, 'JR');
  p.onPremium(5n * EUR); // 2 : 3
  const q = Object.fromEntries(p.balances().map((x) => [x.provider, x]));
  assert.deepEqual([q.senior.premiums, q.junior.premiums], [2n * EUR, 3n * EUR]);
});

test('risk-specific staking: class capital pays its class first, earns 1.5x weight, and one provider backs one class', async () => {
  const { capitalClassOf } = await import('../src/capital.js');
  const memo = (t: string) => Buffer.from([0x60 + t.length, ...Buffer.from(t)]).toString('hex');
  assert.equal(capitalClassOf(memo('kuasa capital')), 'general');
  assert.equal(capitalClassOf(memo('kuasa capital:WI')), 'WI');
  assert.equal(capitalClassOf(memo('kuasa capital:XX')), null);
  const l = new CapitalLedger();
  l.deposit('general', 60n * EUR, 'a');
  l.deposit('wi', 20n * EUR, 'b', 0, 'WI');
  assert.throws(() => l.deposit('wi', 1n * EUR, 'c'), /backs WI/);
  l.onPremium(9n * EUR); // weights 60x2 : 20x3 = 2 : 1
  const b1 = Object.fromEntries(l.balances().map((x) => [x.provider, x]));
  assert.equal(b1.general.premiums, 6n * EUR);
  assert.equal(b1.wi.premiums, 3n * EUR);
  l.onPayout(5n * EUR, 'WI'); // wrong-item loss: the WI backers pay first
  l.onPayout(4n * EUR, 'AM'); // nobody backs AM: shared pro rata (66 : 18)
  const b2 = Object.fromEntries(l.balances().map((x) => [x.provider, x]));
  assert.equal(b2.wi.losses, 5n * EUR + (4n * EUR * 18n) / 84n);
  l.onPayout(40n * EUR, 'WI'); // beyond the WI capital: the rest is shared
  const b3 = Object.fromEntries(l.balances().map((x) => [x.provider, x]));
  assert.equal(b3.wi.balance, 0n, 'first loss exhausted');
  assert.equal(b3.general.balance + b3.wi.balance, 80n * EUR + 9n * EUR - 49n * EUR);
});

test('a booking error is carried by one provider alone', () => {
  const l = new CapitalLedger();
  l.deposit('insurer', 90n * EUR, 'a');
  l.deposit('lp', 10n * EUR, 'b');
  l.adjust('insurer', -8n * EUR);
  const b = Object.fromEntries(l.balances().map((x) => [x.provider, x.balance]));
  assert.deepEqual(b, { insurer: 82n * EUR, lp: 10n * EUR });
  assert.throws(() => l.adjust('nobody', 1n), /unknown/);
});

test('capital price (Nexus bonding curve): A + (SCR/C) * MCR%^4; a buy and an immediate sell never profit', async () => {
  const { unitPrice, sharesFor, valueOf, CAPITAL_CURVE } = await import('../src/capital.js');
  const scr = 1000n * EUR;
  assert.equal(unitPrice({ capital: scr, scr }), CAPITAL_CURVE.A + scr / CAPITAL_CURVE.C, 'MCR% 100%: A + SCR/C = 2 EUDemo');
  assert.equal(unitPrice({ capital: 2n * scr, scr }), CAPITAL_CURVE.A + 16n * scr / CAPITAL_CURVE.C, 'MCR% 200%: 16x the curve term');
  assert.equal(unitPrice({ capital: 5n * EUR, scr: 0n }), CAPITAL_CURVE.A, 'nothing required: floor price');
  const pool = { capital: scr, scr };
  const s = sharesFor(100n * EUR, pool);
  assert.ok(s > 0n && s < 50n * EUR, 'price above 2 EUDemo once the deposit moves the curve');
  const back = valueOf(s, { capital: pool.capital + 100n * EUR, scr });
  assert.ok(back <= 100n * EUR && back > 99n * EUR, `round trip returns at most the deposit: ${back}`);
  assert.equal(valueOf(0n, pool), 0n);
});

test('withdrawal queue: a withdrawal below the solvency floor is queued, paid FIFO as exposure runs off, cancellable, never over-queued', () => {
  const l = new CapitalLedger();
  l.deposit('a', 50n * EUR, 'qa');
  l.deposit('b', 50n * EUR, 'qb');
  const bal = (p: string) => l.balances().find((x) => x.provider === p)!;
  // pool 100, exposure 90: 20 from a would breach, so it queues instead of throwing
  assert.deepEqual(l.withdraw('a', 20n * EUR, { pool: 100n * EUR, exposure: 90n * EUR }), { queued: true, position: 1 });
  assert.equal(bal('a').withdrawn, 0n, 'queued, not yet withdrawn');
  // FIFO: b queues behind a even though 5 alone would fit
  assert.deepEqual(l.withdraw('b', 5n * EUR, { pool: 100n * EUR, exposure: 90n * EUR }), { queued: true, position: 2 });
  // a cannot queue more than its balance less what it already queued (50 - 20 = 30)
  assert.throws(() => l.withdraw('a', 31n * EUR, { pool: 100n * EUR, exposure: 0n }), /balance/);
  // a second request from a adds to its entry and keeps its place (one entry per provider)
  assert.deepEqual(l.withdraw('a', 2n * EUR, { pool: 100n * EUR, exposure: 90n * EUR }), { queued: true, position: 1 });
  // exposure falls to 85: room for 15, so the head (a, 22) is paid 15 and keeps its place for 7; b waits
  assert.deepEqual(l.drainQueue({ pool: 100n * EUR, exposure: 85n * EUR }), [{ provider: 'a', amount: 15n * EUR }]);
  assert.deepEqual(l.queued().map((q) => [q.provider, q.amount]), [['a', 7n * EUR], ['b', 5n * EUR]]);
  // exposure falls to 75: room for 10 in a pool of 85: a's last 7, then b's 5 does not fit whole (3 left), b is paid 3
  assert.deepEqual(l.drainQueue({ pool: 85n * EUR, exposure: 75n * EUR }), [{ provider: 'a', amount: 7n * EUR }, { provider: 'b', amount: 3n * EUR }]);
  assert.equal(bal('a').withdrawn, 22n * EUR);
  assert.deepEqual(l.queued().map((q) => [q.provider, q.amount]), [['b', 2n * EUR]]);
  // b cancels; the queue survives a snapshot round trip until then
  assert.deepEqual(new CapitalLedger(l.snapshot()).queued(), l.queued());
  assert.equal(l.cancelQueued('b'), 2n * EUR);
  assert.deepEqual(l.queued(), []);
  assert.deepEqual(l.withdraw('b', 5n * EUR, { pool: 80n * EUR, exposure: 0n }), { queued: false }, 'empty queue, room: paid at once');
});

test('withdrawal queue: queued capital still takes losses, and is paid what is left of it', () => {
  const l = new CapitalLedger();
  l.deposit('a', 40n * EUR, 'qa');
  l.deposit('b', 60n * EUR, 'qb');
  l.withdraw('a', 40n * EUR, { pool: 100n * EUR, exposure: 100n * EUR });
  l.onPayout(10n * EUR, undefined, true); // a carries 4 although it asked to leave
  assert.equal(l.balances().find((x) => x.provider === 'a')!.losses, 4n * EUR);
  assert.deepEqual(l.drainQueue({ pool: 90n * EUR, exposure: 0n }), [{ provider: 'a', amount: 36n * EUR }]);
  assert.equal(l.balances().find((x) => x.provider === 'a')!.balance, 0n);
  // a provider held (a juror mid-appeal) keeps its place without blocking the queue
  l.withdraw('b', 10n * EUR, { pool: 54n * EUR, exposure: 54n * EUR });
  assert.deepEqual(l.drainQueue({ pool: 54n * EUR, exposure: 0n }, 0, () => true), []);
  assert.equal(l.queued().length, 1);
});
