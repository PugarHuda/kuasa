/**
 * Quota-share reinsurance between the two insurers on the market (Lloyd's style): Kuasa Re takes a fixed
 * share of every Kuasa Cover policy written from the treaty's first policy on, its premium and its paid
 * claims, and allows Kuasa Cover a ceding commission on the premium for having written the business.
 *
 * Settlement is one net EUDemo transfer per run between the two pools, memo "kuasa reinsurance:<treaty>",
 * recorded in .kuasa/reinsurance.json; each insurer books its side from that file (inflow as premium,
 * outflow as a payout shared by its capital providers).
 * Premium is ceded as it is earned (pro rata over each policy's validity), with an IBNR reserve held
 * on the premium of live policies for claims incurred but not yet reported.
 * ponytail: one treaty, fixed terms, settled from Kuasa Cover's own books (policies and payouts it
 * recorded); IBNR is a flat share of earned premium, not a chain-ladder on development triangles;
 * per-period bordereaux and a treaty contract are the upgrade when there are more treaties.
 */
export const TREATY = {
  id: 'qs20',
  cedent: 'Kuasa Cover',
  reinsurer: 'Kuasa Re',
  /** share of premium and of paid claims ceded, in basis points */
  quotaBps: 2000n,
  /** ceding commission on the ceded premium, in basis points */
  commissionBps: 2500n,
  /** Kuasa Cover v3 policy id the treaty starts at: #9, the first policy written on 4 Dec 2026 when the treaty began (earlier ones stay fully with Kuasa Cover) */
  firstPolicyId: 9n,
} as const;

/**
 * IBNR (incurred but not reported) reserve: this share, in basis points, of the premium already earned
 * on policies still live. Assumed (no reporting-delay history yet), not fitted.
 */
export const IBNR_BPS = 1000n;

/** from / until: the policy's validity (ms). A policy without both is taken as fully earned (written premium). */
export type BookPolicy = { policyId: bigint; premium?: bigint; giveback?: { amount: bigint; tx?: string }; from?: number; until?: number };
export type BookRefund = { policyId: bigint; amount: bigint; tx?: string };
export type BookPayout = { claimId: string; amount: bigint; tx: string };
export type BookClaim = { claimId: bigint | string; policyId: bigint | string };
export type Settlement = { at: string; treaty: string; net: string; from: string; to: string; tx: string };

/**
 * What the treaty owes at time `now`, from the cedent's books. `premium` is written premium net of refunds
 * and givebacks; `earned` is the part of it earned by `now` (each policy pro rata over its validity, never
 * more than it kept after refunds and givebacks); the ceded premium is the treaty's share of `earned`.
 * `ibnr` is the cedent's IBNR reserve (IBNR_BPS of earned premium on policies live at `now`, a refunded one being cancelled), reported, not
 * settled. net > 0: the cedent pays the reinsurer (ceded premium after commission exceeds recoveries);
 * net < 0: the reinsurer pays the cedent. `due` is net less what earlier settlements already moved.
 */
export function bordereau(book: { policies: BookPolicy[]; payouts: BookPayout[]; claims: BookClaim[]; refunds?: BookRefund[] }, settled: { net: bigint }[], t: { quotaBps: bigint; commissionBps: bigint; firstPolicyId: bigint } = TREATY, now = Date.now()) {
  const inTreaty = (id: bigint) => id >= t.firstPolicyId;
  const treaty = book.policies.filter((p) => inTreaty(p.policyId));
  // premium the cedent kept, per policy: less pro-rata refunds on cancellation and claim-free givebacks it paid out
  const returnedOf = new Map<string, bigint>();
  const back = (id: bigint, x: bigint) => returnedOf.set(String(id), (returnedOf.get(String(id)) ?? 0n) + x);
  for (const p of treaty) if (p.giveback?.tx) back(p.policyId, p.giveback.amount);
  const cancelled = new Set<string>();
  for (const r of book.refunds ?? []) if (r.tx && inTreaty(BigInt(r.policyId))) { back(BigInt(r.policyId), r.amount); cancelled.add(String(r.policyId)); }
  let premium = 0n, earned = 0n, liveEarned = 0n;
  for (const p of treaty) {
    const written = p.premium ?? 0n;
    const kept = written - (returnedOf.get(String(p.policyId)) ?? 0n);
    premium += kept;
    const timed = p.from !== undefined && p.until !== undefined && p.until > p.from;
    const pro = !timed || now >= p.until! ? written : now <= p.from! ? 0n : (written * BigInt(Math.floor(now - p.from!))) / BigInt(p.until! - p.from!);
    const e = pro < kept ? pro : kept; // a cancelled policy earned only what was not refunded
    earned += e > 0n ? e : 0n;
    if (timed && now < p.until! && !cancelled.has(String(p.policyId)) && e > 0n) liveEarned += e; // a refund means it was cancelled
  }
  const ibnr = (liveEarned * IBNR_BPS) / 10_000n;
  const policyOf = new Map(book.claims.map((c) => [String(c.claimId), BigInt(c.policyId)]));
  const paid = book.payouts.filter((p) => { const pid = policyOf.get(p.claimId); return pid !== undefined && inTreaty(pid); }).reduce((a, p) => a + p.amount, 0n);
  const cededPremium = (earned * t.quotaBps) / 10_000n;
  const commission = (cededPremium * t.commissionBps) / 10_000n;
  const recoveries = (paid * t.quotaBps) / 10_000n;
  const net = cededPremium - commission - recoveries;
  return { premium, earned, ibnr, paid, cededPremium, commission, recoveries, net, due: net - settled.reduce((a, s) => a + s.net, 0n) };
}
