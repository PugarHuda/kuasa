/**
 * Payout SLA: how fast the insurer pays, and what it owes when it pays late. The credit is what makes
 * the SLA a promise rather than a statistic.
 */
import type { ClaimKind } from '@kuasa/core';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SLA_MS = DAY_MS;
/** Premium credit per started day past the target, in percent, capped at 100. */
export const SLA_CREDIT_PCT_PER_DAY = 10;

/** decidedAt without paidAt is a closed, unpaid (rejected) claim; neither is an open claim. */
export type SlaClaim = { id?: string; kind: ClaimKind; filedAt: number; decidedAt?: number; paidAt?: number };
export type SlaBreach = { id?: string; kind: ClaimKind; filedAt: number; elapsedMs: number; paid: boolean };
/** Times in ms; null when nothing has been paid. */
export type SlaReport = { paid: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null; openOverdue: number; slaBreaches: SlaBreach[] };

/** Nearest-rank percentile of sorted values. */
const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]! : null);

export function slaReport(claims: SlaClaim[], now: number, targetMs: number = DEFAULT_SLA_MS): SlaReport {
  const times: number[] = [];
  const slaBreaches: SlaBreach[] = [];
  let openOverdue = 0;
  for (const c of claims) {
    const paid = c.paidAt !== undefined;
    if (!paid && c.decidedAt !== undefined) continue; // rejected: no payout to be late on
    const elapsedMs = (c.paidAt ?? now) - c.filedAt;
    if (paid) times.push(elapsedMs);
    if (elapsedMs <= targetMs) continue;
    if (!paid) openOverdue++;
    slaBreaches.push({ ...(c.id !== undefined ? { id: c.id } : {}), kind: c.kind, filedAt: c.filedAt, elapsedMs, paid });
  }
  times.sort((a, b) => a - b);
  return { paid: times.length, p50Ms: pct(times, 50), p95Ms: pct(times, 95), maxMs: times.at(-1) ?? null, openOverdue, slaBreaches };
}

/** Premium credit owed for one payout that took elapsedMs: 10% per started day past target, at most the premium. */
export function slaCredit(premium: bigint, elapsedMs: number, targetMs: number = DEFAULT_SLA_MS): bigint {
  const late = elapsedMs - targetMs;
  if (late <= 0 || premium <= 0n) return 0n;
  const p = Math.min(100, Math.ceil(late / DAY_MS) * SLA_CREDIT_PCT_PER_DAY);
  return (premium * BigInt(p)) / 100n;
}
