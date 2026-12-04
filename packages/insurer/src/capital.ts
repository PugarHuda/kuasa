/**
 * Capital providers (the mutual / Nexus pattern): anyone can put EUDemo into the pool and share its
 * result. Premiums and claim payouts are split pro rata to each provider's balance at that moment.
 * Capital backs live cover, so a withdrawal that would leave the pool short of every live limit
 * (pool - amount < exposure) is queued, not refused (Nexus / Lloyd's style), and paid FIFO once exposure
 * runs off or premiums arrive. Integer arithmetic; rounding remainders go to the largest balance.
 */
/**
 * Risk-specific staking (Nexus Mutual's pattern): a provider may back one risk class, named by the
 * reason-code family of the claims it pays for: AM (agent mistakes), WI (wrong items), ML (merchant
 * loss). Class capital is first loss for its class and earns premiums at 1.5x weight for it.
 */
export type RiskClass = 'AM' | 'WI' | 'ML';
export const RISK_CLASSES: RiskClass[] = ['AM', 'WI', 'ML'];
/**
 * Tranches (Sherlock / Risk Harbor style): junior capital ("kuasa capital:junior", kept as 'JR') takes
 * claim losses of every class after the class capital and before everyone else, and earns premiums at
 * the same 1.5x weight. Everyone else is the senior tranche.
 */
export type CapitalClass = RiskClass | 'JR';
type Queued = { provider: string; amount: bigint; at: number };
type Account = { provider: string; deposited: bigint; premiums: bigint; losses: bigint; withdrawn: bigint; lots?: { amount: bigint; at: number }[]; class?: CapitalClass };

const memoText = (hex: string | undefined) => {
  if (!hex || !/^[0-9a-f]*$/i.test(hex)) return null;
  const b = Buffer.from(hex, 'hex');
  const [len, start] = b[0] >= 0x60 && b[0] <= 0x77 ? [b[0] - 0x60, 1] : b[0] === 0x78 ? [b[1], 2] : [-1, 0];
  return len >= 0 && b.length === start + len ? b.subarray(start).toString('utf8') : null;
};
/** A capital deposit is an EUDemo transfer into the pool with the memo "kuasa capital" (general), "kuasa capital:AM|WI|ML" or "kuasa capital:junior". */
export function capitalClassOf(hex: string | undefined): CapitalClass | 'general' | null {
  const t = memoText(hex);
  if (t === 'kuasa capital') return 'general';
  if (t === 'kuasa capital:junior') return 'JR';
  const m = t?.match(/^kuasa capital:(AM|WI|ML)$/);
  return m ? (m[1] as RiskClass) : null;
}
export const isCapitalMemo = (hex: string | undefined) => capitalClassOf(hex) !== null;
const balanceOf = (a: Account) => a.deposited + a.premiums - a.losses - a.withdrawn;

export class CapitalLedger {
  private accounts = new Map<string, Account>();
  private txs = new Set<string>();
  /** Withdrawals waiting for the solvency floor, oldest first. Queued capital stays capital (earns, takes losses) until paid. */
  private queue: Queued[] = [];

  constructor(snapshot?: { accounts: Account[]; txs: string[]; queue?: Queued[] }) {
    for (const a of snapshot?.accounts ?? []) this.accounts.set(a.provider, { ...a });
    for (const t of snapshot?.txs ?? []) this.txs.add(t);
    this.queue = (snapshot?.queue ?? []).map((q) => ({ ...q }));
  }

  snapshot() {
    return { accounts: [...this.accounts.values()].map((a) => ({ ...a })), txs: [...this.txs], queue: this.queued() };
  }

  queued() { return this.queue.map((q) => ({ ...q })); }
  private queuedBy = (provider: string) => this.queue.filter((q) => q.provider === provider).reduce((s, q) => s + q.amount, 0n);

  /** Marks a transaction as used (e.g. a premium payment) so it can never be booked as capital. */
  reserve(tx: string) { this.txs.add(tx); }

  /** A verified transfer into the pool (each transaction counts once). A provider backs one class (or none) for good. */
  deposit(provider: string, amount: bigint, tx: string, at = 0, cls?: CapitalClass) {
    if (this.txs.has(tx)) throw new Error('deposit already recorded');
    if (amount <= 0n) throw new Error('deposit must be positive');
    const prev = this.accounts.get(provider);
    if (prev && prev.class !== cls) throw new Error(`this provider backs ${prev.class ?? 'the general pool'}; use another account for a different class`);
    this.txs.add(tx);
    const a = prev ?? { provider, deposited: 0n, premiums: 0n, losses: 0n, withdrawn: 0n, ...(cls ? { class: cls } : {}) };
    a.deposited += amount;
    a.lots = [...(a.lots ?? []), { amount, at }];
    this.accounts.set(provider, a);
  }

  /** Splits `amount` over `among` by weighted balance; returns what could not be placed (nobody to carry it). */
  private split(amount: bigint, field: 'premiums' | 'losses', among = [...this.accounts.values()], weight = (_a: Account) => 2n) {
    const live = among.filter((a) => balanceOf(a) > 0n);
    const w = (a: Account) => balanceOf(a) * weight(a);
    const total = live.reduce((s, a) => s + w(a), 0n);
    if (total === 0n || amount === 0n) return amount;
    let given = 0n;
    const shares = live.map((a) => { const x = (amount * w(a)) / total; given += x; return [a, x] as const; });
    for (const [a, x] of shares) a[field] += x;
    const largest = live.reduce((m, a) => (w(a) > w(m) ? a : m));
    largest[field] += amount - given; // rounding remainder
    return 0n;
  }

  /** Premiums: pro rata to balance, class capital weighted 1.5x (it carries first loss). */
  onPremium(amount: bigint) { this.split(amount, 'premiums', undefined, (a) => (a.class ? 3n : 2n)); }

  /**
   * A payout. A claim (claim = true) is paid first by its class's capital, then by the junior tranche,
   * each up to its balance; the rest (and refunds or givebacks, which are not losses) is shared by
   * everyone pro rata.
   */
  onPayout(amount: bigint, cls?: RiskClass, claim = false) {
    let rest = amount;
    const layer = (c: CapitalClass) => {
      const backers = [...this.accounts.values()].filter((a) => a.class === c && balanceOf(a) > 0n);
      const room = backers.reduce((s, a) => s + balanceOf(a), 0n);
      const first = rest < room ? rest : room;
      if (first > 0n) { this.split(first, 'losses', backers); rest -= first; }
    };
    if (cls) layer(cls);
    if (claim) layer('JR');
    if (rest > 0n) this.split(rest, 'losses');
  }

  /** A booking error found against the chain, carried by one provider alone (the insurer, whose books they are). */
  adjust(provider: string, amount: bigint) {
    const a = this.accounts.get(provider);
    if (!a) throw new Error('unknown provider');
    if (amount < 0n) a.losses += -amount; else a.premiums += amount;
  }

  /**
   * lockupMs: capital deposited more recently than this cannot leave (no just-in-time premium capture).
   * Booked as withdrawn when the pool stays above exposure and nobody is queued ahead; otherwise queued
   * (position is 1-based). What a provider already queued is no longer available to withdraw again.
   */
  withdraw(provider: string, amount: bigint, pool: { pool: bigint; exposure: bigint }, now = Date.now(), lockupMs = 0): { queued: false } | { queued: true; position: number } {
    const a = this.accounts.get(provider);
    const free = a ? balanceOf(a) - this.queuedBy(provider) : 0n;
    if (!a || amount <= 0n || amount > free) throw new Error("amount exceeds this provider's balance (less what it already queued)");
    const locked = (a.lots ?? []).filter((l) => l.at > now - lockupMs).reduce((sum, l) => sum + l.amount, 0n);
    if (amount > free - locked) throw new Error(`capital deposited in the last ${Math.round(lockupMs / 86_400_000)} days is locked`);
    if (this.queue.length || pool.pool - amount < pool.exposure) {
      // FIFO: nobody jumps the queue. One entry per provider: a second request joins it and the whole entry
      // goes to the back (a small early request cannot hold a place for a larger one)
      const mine = this.queue.findIndex((q) => q.provider === provider);
      const prior = mine >= 0 ? this.queue.splice(mine, 1)[0].amount : 0n;
      return { queued: true, position: this.queue.push({ provider, amount: prior + amount, at: now }) };
    }
    a.withdrawn += amount;
    return { queued: false };
  }

  /**
   * Queued withdrawals that can be paid now, oldest first, booked as withdrawn (pay them; unwithdraw on a
   * failed payment). Stops at the first that would breach pool - paid >= exposure. A request shrinks to
   * the balance losses left it; `hold` skips a provider (e.g. a juror mid-appeal) without losing its place.
   */
  drainQueue(pool: { pool: bigint; exposure: bigint }, _now = Date.now(), hold = (_p: string) => false) {
    const out: { provider: string; amount: bigint }[] = [];
    let paid = 0n;
    for (const q of [...this.queue]) {
      const a = this.accounts.get(q.provider);
      const amount = a && balanceOf(a) < q.amount ? balanceOf(a) : q.amount;
      if (!a || amount <= 0n) { this.queue.splice(this.queue.indexOf(q), 1); continue; } // nothing left to pay
      if (hold(q.provider)) continue;
      // the head is paid what fits and keeps its place for the rest: a large request cannot block the queue
      const room = pool.pool - paid - pool.exposure;
      if (room <= 0n) break;
      const pay = amount < room ? amount : room;
      if (pay < amount) q.amount = amount - pay; else this.queue.splice(this.queue.indexOf(q), 1);
      a.withdrawn += pay;
      paid += pay;
      out.push({ provider: q.provider, amount: pay });
      if (pay < amount) break;
    }
    return out;
  }

  /** A provider takes back its queued requests; returns the amount no longer queued. */
  cancelQueued(provider: string) {
    const amount = this.queuedBy(provider);
    this.queue = this.queue.filter((q) => q.provider !== provider);
    return amount;
  }

  /** The payment for a withdrawal failed: put it back. */
  unwithdraw(provider: string, amount: bigint) {
    const a = this.accounts.get(provider);
    if (a) a.withdrawn -= amount;
  }

  balances() {
    return [...this.accounts.values()].map((a) => ({ ...a, balance: balanceOf(a) }));
  }
}

/**
 * Price of one unit of pool capital (Nexus Mutual's bonding curve): price = A + (SCR / C) * MCR%^4, where
 * MCR% = capital / SCR. With MCR% = capital / SCR that is A + capital^4 / (C * SCR^3): capital is cheap
 * while the pool is thin against what it must hold, and dearer the more it is over-capitalised.
 * Amounts in micro-EUDemo; a price is micro-EUDemo per whole unit (10^6 micro-units).
 * ponytail: no MCR% floor/ceiling on buys and sells as Nexus has (withdraw() already queues anything that
 * would leave exposure uncovered); a SCR of 0 prices at A.
 */
export const CAPITAL_CURVE = {
  /** floor price of a unit, micro-EUDemo (1 EUDemo) */
  A: 1_000_000n,
  /** curve steepness: at MCR% = 100% a unit costs A + SCR / C */
  C: 1_000n,
};
const UNIT = 1_000_000n;
export type PoolCapital = { capital: bigint; scr: bigint };

export function unitPrice({ capital, scr }: PoolCapital, k = CAPITAL_CURVE) {
  if (scr <= 0n || capital <= 0n) return k.A;
  return k.A + capital ** 4n / (k.C * scr ** 3n);
}

/** Units (micro-units) a deposit buys, at the price halfway along the curve the deposit moves (rounded down). */
export function sharesFor(deposit: bigint, pool: PoolCapital, k = CAPITAL_CURVE) {
  if (deposit <= 0n) return 0n;
  return (deposit * UNIT) / unitPrice({ capital: pool.capital + deposit / 2n, scr: pool.scr }, k);
}

/**
 * What redeeming `shares` pays: the largest v with v <= shares * price(capital - v/2), the mirror of
 * sharesFor, so buying and selling back at once never returns more than was put in.
 */
export function valueOf(shares: bigint, pool: PoolCapital, k = CAPITAL_CURVE) {
  let lo = 0n, hi = pool.capital;
  while (lo < hi) {
    const v = (lo + hi + 1n) / 2n;
    if ((shares * unitPrice({ capital: pool.capital - v / 2n, scr: pool.scr }, k)) / UNIT >= v) lo = v; else hi = v - 1n;
  }
  return lo;
}
