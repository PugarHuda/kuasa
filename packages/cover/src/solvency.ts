/**
 * Proof of solvency from on-chain data: the pool balance against the cover still owed by every
 * live policy (limit minus what it already paid out). Anyone can recompute it from the contract.
 */
export type SolvencyInput = {
  pool: bigint;
  now: number;
  policies: { limit: bigint; paidOut: bigint; premium: bigint; validUntilMs: bigint; status: 'Active' | 'Cancelled' }[];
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
 * Solvency II style capital requirement for the live book: a one-year 99.5% value at risk of claims on
 * live policies, simulated from this insurer's own history (claims per policy, mean payout), each policy
 * capped at the cover it still owes. SCR = VaR 99.5% less the best estimate (the mean); the ratio is
 * own funds (pool less the best estimate) over the SCR, as a regulator reads it (>= 1 means covered).
 * Seeded, so anyone recomputing it from the same contract gets the same figures.
 * ponytail: frequency-severity from the book's own (small, demo) history, no correlation or cat load;
 * an internal model would fit severity per reason code and add a premium-risk charge.
 */
export function capitalRequirement({ pool, now, policies, claims }: SolvencyInput, runs = 10_000) {
  const live = policies.filter((p) => p.status === 'Active' && Number(p.validUntilMs) > now).map((p) => Number(p.limit - p.paidOut) / 1e6);
  const paid = claims.filter((c) => c.status === 'Approved' || c.status === 'Paid').length;
  const lambda = Math.min(policies.length ? paid / policies.length : 0, 50); // claims per policy over its life
  runs = Math.max(1000, Math.min(runs, Math.floor(2_000_000 / Math.max(live.length, 1)))); // bounded work for a large book
  const severity = paid ? Number(policies.reduce((a, p) => a + p.paidOut, 0n)) / 1e6 / paid : 0;
  let seed = 42;
  const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  const poisson = (l: number) => { let k = 0, q = 1; const L = Math.exp(-l); do { k++; q *= rnd(); } while (q > L); return k - 1; };
  const losses: number[] = [];
  for (let r = 0; r < runs; r++) losses.push(live.reduce((a, cap) => a + Math.min(cap, poisson(lambda) * severity), 0));
  losses.sort((a, b) => a - b);
  const mean = losses.reduce((a, b) => a + b, 0) / runs;
  const var995 = losses[Math.floor(runs * 0.995)] ?? 0;
  const scr = Math.max(var995 - mean, 0);
  const ownFunds = Number(pool) / 1e6 - mean;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return { method: 'one-year VaR 99.5%, frequency-severity from own claims history, seeded', claimsPerPolicy: r2(lambda), meanPayout: r2(severity), bestEstimate: r2(mean), var995: r2(var995), scr: r2(scr), solvencyRatio: scr > 0 ? r2(ownFunds / scr) : null };
}
