/**
 * Kuasa Cover risk engine: a transparent, rule-based premium. Illustrative rates, not actuarial
 * advice. Every input comes from chain data or a verified proof, read by the insurer service.
 *
 * All arithmetic is integer: multipliers are basis points (10_000 = x1.0), amounts are atomic.
 */

export type RiskInput = {
  /** Cover limit (atomic units of the payment asset). */
  limit: bigint;
  days: number;
  mandate: { maxPerOrder: bigint; categories: string[]; merchants?: string[] };
  /** Age + residency proven in a verified Verify & Access record bound to the agent. */
  provenAgeAndResidency: boolean;
  ownerKind: 'person' | 'business';
  /** Incidents filed against the mandate (on-chain counter). */
  incidents: number;
  /** Receipts recorded under the mandate (on-chain counter). */
  receipts: number;
  /** Claims already paid to this agent across its policies (on-chain, cover contract). */
  paidClaims?: number;
  /** Per-order top-up cover instead of period cover. */
  order?: { amount: bigint };
  /** v3: the agent's operator posted a CCD bond on the cover contract (slashed on proven fraud). */
  bonded?: boolean;
  /** Orders this mandate placed in the insurer's recent on-chain window (order velocity, Radar-style). */
  recentOrders?: number;
  /** What this mandate spent in that window (spend surge: amount, not only count). */
  recentSpend?: bigint;
  /** Portable reputation: ERC-8004 feedback from other insurers (count, average score 0-100). */
  externalReputation?: { count: number; average: number };
  /** Kuasa's own claims book, read from its cover contracts (period policies only). */
  book?: Book;
};

/** Claims experience of the whole book: what was paid against how much cover was in force, and for how long. */
export type Book = {
  /** Cover in force: sum of limit x days elapsed, in atomic units x days. */
  exposure: bigint;
  /** Claims paid on that cover, atomic units. */
  paid: bigint;
  claims: number;
  premiums: bigint;
};

const BOOK_K = 10_000n * 1_000_000n; // credibility constant: 10,000 EUDemo-days of cover
const BOOK_CAP = 12_500n; // ponytail: at most x1.25 until the book is credible; a larger, non-demo book lifts this cap

/**
 * Book experience with Buhlmann credibility: the observed claims rate per 30 days of cover, blended with the
 * 2% prior by Z = exposure / (exposure + K), as a multiplier on the base rate (x0.9..x1.25).
 */
export function bookFactor(b: Book): { bps: bigint; observedBps: bigint; indicatedBps: bigint; z: number; lossRatio: number | null } {
  if (b.exposure <= 0n) return { bps: BPS, observedBps: 0n, indicatedBps: BPS, z: 0, lossRatio: null };
  const observedBps = (b.paid * 30n * BPS) / b.exposure; // claims paid as bps of the limit per 30 days
  const blended = (BASE_BPS_PER_30_DAYS * BOOK_K + observedBps * b.exposure) / (BOOK_K + b.exposure);
  const indicatedBps = (blended * BPS) / BASE_BPS_PER_30_DAYS;
  const bps = indicatedBps < 9_000n ? 9_000n : indicatedBps > BOOK_CAP ? BOOK_CAP : indicatedBps;
  return { bps, observedBps, indicatedBps, z: Number(b.exposure) / Number(BOOK_K + b.exposure), lossRatio: b.premiums > 0n ? Number(b.paid) / Number(b.premiums) : null };
}

/** Concordium prices energy in euros on-chain (chain parameter euroPerEnergy); this is what a policy costs the insurer to run. */
export const POLICY_ENERGY = 2_800n; // measured on testnet: issuePolicy ~2,000 NRG + the premium settlement ~800 NRG
export function expenseLoad(euroPerEnergy: { numerator: bigint; denominator: bigint }, energy = POLICY_ENERGY): bigint {
  // EUDemo is a 6-decimal euro token: euros x 1e6, rounded up (the insurer never runs a policy at a loss on fees)
  return (energy * euroPerEnergy.numerator * 1_000_000n + euroPerEnergy.denominator - 1n) / euroPerEnergy.denominator;
}

export type Factor = { name: string; multiplier: number; reason: string };
export type Quote = { premium: bigint; factors: Factor[] };

const BPS = 10_000n;
const BASE_BPS_PER_30_DAYS = 200n; // 2% of the limit
const CATEGORY_BPS = new Map<string, bigint>([['groceries', 10_000n], ['insurance', 10_000n], ['wine', 12_000n], ['vape', 14_000n]]);
const TOP_UP_BPS = 150n; // 1.5% of the order
const TOP_UP_MIN = 100_000n; // 0.10 in a 6-decimal asset

/**
 * Experience rating with Buhlmann credibility. Prior: a claim on 2% of orders (f0 = 1/50), weighted as
 * K = 50 orders. With n orders seen and c paid claims, Z = n/(n+K) and the factor is
 * Z*(c/n)/f0 + (1-Z) = 50*(1+c)/(n+50), clamped to x0.7..x2. New agents are neutral; every order
 * without a claim earns credibility; a claim weighs more the fewer orders back it.
 */
export function experienceBps(orders: number, paidClaims: number): bigint {
  const c = BigInt(Math.max(0, Math.floor(paidClaims)));
  const n = BigInt(Math.max(0, Math.floor(orders), Math.floor(paidClaims))); // a paid claim implies an order
  const bps = (BPS * 50n * (1n + c)) / (n + 50n);
  // a paid claim never earns a discount: many small receipts must not dilute a claim below the prior
  const floor = c > 0n ? BPS : 7_000n;
  return bps < floor ? floor : bps > 20_000n ? 20_000n : bps;
}

export function quote(input: RiskInput): Quote | { refused: string } {
  if (input.order) {
    if (input.order.amount <= 0n) return { refused: 'order amount must be positive' };
    const pct = (input.order.amount * TOP_UP_BPS) / BPS;
    const base = pct > TOP_UP_MIN ? pct : TOP_UP_MIN;
    const factors: Factor[] = [{ name: 'order top-up', multiplier: 1, reason: '1.5% of the order, minimum 0.10' }];
    // Per-order risk scoring: an agent buying fast (a loop, an injection) is riskier per order.
    const n = input.recentOrders ?? 0;
    let v = BPS;
    if (n >= 3) {
      v = BPS + 2_500n * BigInt(n - 2) > 20_000n ? 20_000n : BPS + 2_500n * BigInt(n - 2);
      factors.push({ name: 'order velocity', multiplier: Number(v) / 10_000, reason: `${n} orders on this mandate in the last minutes` });
    }
    // Spend surge: this order plus the window's spend above twice the mandate's per-order cap.
    const spend = (input.recentSpend ?? 0n) + input.order.amount;
    if (spend > 2n * input.mandate.maxPerOrder) {
      factors.push({ name: 'spend surge', multiplier: 1.25, reason: `${spend} spent in the last minutes, over twice the per-order cap` });
      v = (v * 12_500n) / BPS;
    }
    if (v > 20_000n) v = 20_000n; // velocity and surge together: at most x2
    return { premium: v === BPS ? base : (base * v + BPS / 2n) / BPS, factors };
  }
  if (input.limit <= 0n) return { refused: 'limit must be positive' };
  if (!Number.isInteger(input.days) || input.days <= 0 || input.days > 365) return { refused: 'days must be 1..365' };

  const unknown = input.mandate.categories.find((c) => !CATEGORY_BPS.has(c));
  if (unknown !== undefined) return { refused: `unknown category: ${unknown}` };

  const applied: { name: string; bps: bigint; reason: string }[] = [];
  applied.push({ name: 'base', bps: BPS, reason: '2% of the limit per 30 days' });

  // tightness = maxPerOrder / limit, compared in integers (x4 <= limit means <= 0.25)
  const tight = input.mandate.maxPerOrder * 4n <= input.limit ? 8_000n : input.mandate.maxPerOrder * 2n <= input.limit ? 9_000n : BPS;
  applied.push({ name: 'mandate tightness', bps: tight, reason: 'smaller per-order limit relative to cover limits single-order losses' });

  if (input.mandate.merchants?.length) applied.push({ name: 'merchant allowlist', bps: 9_000n, reason: 'agent may only pay listed merchants' });

  const cat = input.mandate.categories.reduce((m, c) => (CATEGORY_BPS.get(c)! > m ? CATEGORY_BPS.get(c)! : m), BPS);
  applied.push({ name: 'category', bps: cat, reason: `riskiest category in mandate: ${input.mandate.categories.join(', ')}` });

  if (input.provenAgeAndResidency) applied.push({ name: 'proven attributes', bps: 9_000n, reason: 'owner proved age and residency with a ZK proof bound to the agent' });
  if (input.bonded) applied.push({ name: 'operator bond', bps: 9_000n, reason: 'the agent operator bonded the agent with CCD, slashed on proven fraud' });
  const ext = input.externalReputation;
  if (ext && ext.count >= 3) {
    // 70 is neutral; every point below costs 1%, every point above saves 1% (x0.85 to x1.3)
    const raw = 10_000 + Math.round((70 - ext.average) * 100);
    const r = BigInt(Math.min(13_000, Math.max(8_500, raw)));
    if (r !== BPS) applied.push({ name: 'portable reputation (ERC-8004)', bps: r, reason: `${ext.count} claim outcomes from other insurers on Ethereum's ERC-8004 registry, average ${ext.average}/100` });
  }
  if (input.ownerKind === 'business') applied.push({ name: 'business owner', bps: 8_500n, reason: 'LEI-verified business principal' });
  if (input.incidents > 0) applied.push({ name: 'incidents', bps: BPS + 2_500n * BigInt(input.incidents), reason: `${input.incidents} incident(s) on the mandate` });
  const paid = input.paidClaims ?? 0;
  const exp = experienceBps(input.receipts, paid);
  if (exp !== BPS) applied.push({ name: 'experience (credibility)', bps: exp, reason: `${paid} paid claim(s) over ${Math.max(input.receipts, paid)} order(s), Buhlmann-weighted against a 2% prior` });
  if (input.book) {
    const b = bookFactor(input.book);
    const lr = b.lossRatio === null ? 'no premiums yet' : `loss ratio ${Math.round(b.lossRatio * 100)}%`;
    if (b.bps !== BPS) applied.push({ name: "Kuasa's claims book", bps: b.bps, reason: `${input.book.claims} paid claims, ${Number(input.book.paid) / 1e6} on ${Math.round(Number(input.book.exposure) / 1e6)} EUDemo-days of cover (${lr}, ${(Number(b.observedBps) / 100).toFixed(1)}% a month against a 2% prior); credibility ${Math.round(b.z * 100)}% indicates x${(Number(b.indicatedBps) / 10_000).toFixed(2)}${b.indicatedBps > b.bps ? `, held at x${Number(b.bps) / 10_000} until the book is larger (most of it is demo runs that make mistakes on purpose)` : ''}` });
  }

  let num = input.limit * BASE_BPS_PER_30_DAYS * BigInt(input.days);
  let den = BPS * 30n;
  for (const f of applied) {
    num *= f.bps;
    den *= BPS;
  }
  const premium = (num * 2n + den) / (den * 2n); // round half up
  return { premium, factors: applied.map((f) => ({ name: f.name, multiplier: Number(f.bps) / 10_000, reason: f.reason })) };
}
