/**
 * Quota-share reinsurance between the two insurers on the market (Lloyd's style): Kuasa Re takes a fixed
 * share of every Kuasa Cover policy written from the treaty's first policy on, its premium and its paid
 * claims, and allows Kuasa Cover a ceding commission on the premium for having written the business.
 *
 * Settlement is one net EUDemo transfer per run between the two pools, memo "kuasa reinsurance:<treaty>",
 * recorded in .kuasa/reinsurance.json; each insurer books its side from that file (inflow as premium,
 * outflow as a payout shared by its capital providers).
 * ponytail: one treaty, fixed terms, settled from Kuasa Cover's own books (policies and payouts it
 * recorded), on written premium net of refunds and givebacks rather than earned premium; per-period
 * bordereaux, earned premium and a treaty contract are the upgrade when there are more treaties.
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

export type BookPolicy = { policyId: bigint; premium?: bigint; giveback?: { amount: bigint; tx?: string } };
export type BookRefund = { policyId: bigint; amount: bigint; tx?: string };
export type BookPayout = { claimId: string; amount: bigint; tx: string };
export type BookClaim = { claimId: bigint | string; policyId: bigint | string };
export type Settlement = { at: string; treaty: string; net: string; from: string; to: string; tx: string };

/**
 * What the treaty owes to date, from the cedent's books (premium net of refunds and givebacks). net > 0: the cedent pays the reinsurer
 * (ceded premium after commission exceeds recoveries); net < 0: the reinsurer pays the cedent.
 * `due` is net less what earlier settlements already moved (signed the same way).
 */
export function bordereau(book: { policies: BookPolicy[]; payouts: BookPayout[]; claims: BookClaim[]; refunds?: BookRefund[] }, settled: { net: bigint }[], t: { quotaBps: bigint; commissionBps: bigint; firstPolicyId: bigint } = TREATY) {
  const inTreaty = (id: bigint) => id >= t.firstPolicyId;
  // premium the cedent kept: less pro-rata refunds on cancellation and claim-free givebacks it paid out
  const treaty = book.policies.filter((p) => inTreaty(p.policyId));
  const written = treaty.reduce((a, p) => a + (p.premium ?? 0n), 0n);
  const returned = treaty.reduce((a, p) => a + (p.giveback?.tx ? p.giveback.amount : 0n), 0n)
    + (book.refunds ?? []).filter((r) => r.tx && inTreaty(BigInt(r.policyId))).reduce((a, r) => a + r.amount, 0n);
  const premium = written - returned;
  const policyOf = new Map(book.claims.map((c) => [String(c.claimId), BigInt(c.policyId)]));
  const paid = book.payouts.filter((p) => { const pid = policyOf.get(p.claimId); return pid !== undefined && inTreaty(pid); }).reduce((a, p) => a + p.amount, 0n);
  const cededPremium = (premium * t.quotaBps) / 10_000n;
  const commission = (cededPremium * t.commissionBps) / 10_000n;
  const recoveries = (paid * t.quotaBps) / 10_000n;
  const net = cededPremium - commission - recoveries;
  return { premium, paid, cededPremium, commission, recoveries, net, due: net - settled.reduce((a, s) => a + s.net, 0n) };
}
