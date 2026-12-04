/**
 * Proof of solvency from on-chain data: the pool balance against the cover still owed by every
 * live policy (limit minus what it already paid out). Anyone can recompute it from the contract.
 */
export type SolvencyInput = {
  pool: bigint;
  now: number;
  /** merchants: the mandate's merchant allowlist (where this policy's agent may pay), for the stress test */
  policies: { limit: bigint; paidOut: bigint; premium: bigint; validUntilMs: bigint; status: 'Active' | 'Cancelled'; merchants?: string[] }[];
  claims: { status: string }[];
};

export function solvency({ pool, now, policies, claims }: SolvencyInput) {
  const live = policies.filter((p) => p.status === 'Active' && Number(p.validUntilMs) > now);
  const exposure = live.reduce((a, p) => a + (p.limit - p.paidOut), 0n);
  return {
    pool, exposure, livePolicies: live.length,
    premiums: policies.reduce((a, p) => a + p.premium, 0n),
    paidOut: policies.reduce((a, p) => a + p.paidOut, 0n),
    openClaims: claims.filter((c) => ['Filed', 'Assessed', 'Approved'].includes(c.status)).length,
    /** pool / exposure, 3 decimals; null when nothing is exposed. */
    coverage: exposure === 0n ? null : Number((pool * 1000n) / exposure) / 1000,
    solvent: pool >= exposure,
  };
}

/**
 * Common shock (correlation): in a run, with probability `probability`, one systemic event (a merchant
 * failing, a bad model update shared by many agents) makes each live policy claim its full remaining cover
 * with probability `share`. Without it the simulated policies are independent and the tail is too thin.
 * ponytail: assumed, not calibrated (no shock in the history yet); refit once the book has a real event.
 */
export const COMMON_SHOCK = { probability: 0.02, share: 0.25 };
export type Shock = typeof COMMON_SHOCK;

const live = (policies: SolvencyInput['policies'], now: number) => policies.filter((p) => p.status === 'Active' && Number(p.validUntilMs) > now);
/** Claims per policy over its life and mean payout, from the book's own history. */
function history({ policies, claims }: SolvencyInput) {
  const paid = claims.filter((c) => c.status === 'Approved' || c.status === 'Paid').length;
  const lambda = Math.min(policies.length ? paid / policies.length : 0, 50);
  const severity = paid ? Number(policies.reduce((a, p) => a + p.paidOut, 0n)) / 1e6 / paid : 0;
  return { lambda, severity };
}
const r2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Solvency II style capital requirement for the live book: a one-year 99.5% value at risk of claims on
 * live policies, simulated from this insurer's own history (claims per policy, mean payout), each policy
 * capped at the cover it still owes, plus a common shock (COMMON_SHOCK) that correlates the policies.
 * SCR = VaR 99.5% less the best estimate (the mean); the ratio is own funds (pool less the best estimate)
 * over the SCR, as a regulator reads it (>= 1 means covered).
 * Seeded, so anyone recomputing it from the same contract gets the same figures.
 * ponytail: frequency-severity from the book's own (small, demo) history; an internal model would fit
 * severity per reason code and add a premium-risk charge.
 */
export function capitalRequirement(input: SolvencyInput, runs = 10_000, shock: Shock = COMMON_SHOCK) {
  const caps = live(input.policies, input.now).map((p) => Number(p.limit - p.paidOut) / 1e6);
  const { lambda, severity } = history(input);
  runs = Math.max(1000, Math.min(runs, Math.floor(2_000_000 / Math.max(caps.length, 1)))); // bounded work for a large book
  let seed = 42;
  const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  const poisson = (l: number) => { let k = 0, q = 1; const L = Math.exp(-l); do { k++; q *= rnd(); } while (q > L); return k - 1; };
  const losses: number[] = [];
  for (let r = 0; r < runs; r++) {
    const shocked = rnd() < shock.probability;
    losses.push(caps.reduce((a, cap) => a + (shocked && rnd() < shock.share ? cap : Math.min(cap, poisson(lambda) * severity)), 0));
  }
  losses.sort((a, b) => a - b);
  const mean = losses.reduce((a, b) => a + b, 0) / runs;
  const var995 = losses[Math.floor(runs * 0.995)] ?? 0;
  const scr = Math.max(var995 - mean, 0);
  const ownFunds = Number(input.pool) / 1e6 - mean;
  return { method: 'one-year VaR 99.5%, frequency-severity from own claims history plus a common shock, seeded', claimsPerPolicy: r2(lambda), meanPayout: r2(severity), shock, bestEstimate: r2(mean), var995: r2(var995), scr: r2(scr), solvencyRatio: scr > 0 ? r2(ownFunds / scr) : null };
}

/**
 * Deterministic stress scenarios on the live book, each with its loss (EUDemo) and the solvency ratio
 * after it: own funds less the loss, over the SCR (`base`, the capital requirement already computed).
 * - largest merchant fails: every live policy whose mandate may pay that merchant claims its full remaining cover
 * - 2x claim frequency: the expected loss with twice the historical claims per policy, each capped by its cover
 * ponytail: the SCR is held fixed after the loss (conservative: a paid limit no longer needs capital).
 */
export function stressTest(input: SolvencyInput, base = capitalRequirement(input)) {
  const book = live(input.policies, input.now);
  const owed = (p: (typeof book)[number]) => Number(p.limit - p.paidOut) / 1e6;
  const atMerchant = new Map<string, number>();
  for (const p of book) for (const m of new Set(p.merchants ?? [])) atMerchant.set(m, (atMerchant.get(m) ?? 0) + owed(p));
  const [merchant, merchantLoss] = [...atMerchant].reduce<[string | null, number]>((best, x) => (x[1] > best[1] ? x : best), [null, 0]);
  const { lambda, severity } = history(input);
  const ownFunds = Number(input.pool) / 1e6 - base.bestEstimate;
  const scenario = (name: string, loss: number, at: string | null = null) => ({ name, merchant: at, loss: r2(loss), solvencyRatio: base.scr > 0 ? r2((ownFunds - loss) / base.scr) : null });
  return [
    scenario('largest merchant fails', merchantLoss, merchant),
    scenario('2x claim frequency', book.reduce((a, p) => a + Math.min(owed(p), 2 * lambda * severity), 0)),
  ];
}
