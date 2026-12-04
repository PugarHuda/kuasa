/**
 * Agent/merchant collusion heuristic for parametric duplicate-order claims (AgentMistake, AM10).
 * A duplicate pays on two receipts, so an agent and a merchant could stage duplicates and split the
 * payout. Biased to few false positives: a flag routes the claim to a human, it never rejects it.
 */
import type { ClaimKind } from '@kuasa/core';

/** Concentration: at least this many paid duplicates for one agent ... */
export const CONCENTRATION_MIN_CLAIMS = 3;
/** ... with at least this share at a single merchant. */
export const CONCENTRATION_SHARE = 0.6;
/** Burst: this many duplicates on one agent/merchant pair ... */
export const BURST_COUNT = 3;
/** ... within this window. */
export const BURST_WINDOW_MS = 24 * 60 * 60 * 1000;

export type PastClaim = {
  agentPayer: string; merchant: string; kind: ClaimKind; paidAt: number; amount: bigint;
  /** Evidence reason code; when given, only AM10 (duplicate order) counts. */
  reason?: string;
  /** The merchant also refunded the order the claim paid for (double recovery). */
  refundedByMerchant?: boolean;
};
export type FlaggedPair = { agentPayer: string; merchant: string; claims: number; share: number; reasons: string[] };
export type CollusionResult = { flagged: boolean; pairs: FlaggedPair[]; reasons: string[] };

export function detectCollusion(claims: PastClaim[]): CollusionResult {
  const dups = claims.filter((c) => c.kind === 'AgentMistake' && (c.reason === undefined || c.reason === 'AM10'));
  const perAgent = new Map<string, number>();
  const perPair = new Map<string, PastClaim[]>();
  for (const c of dups) {
    perAgent.set(c.agentPayer, (perAgent.get(c.agentPayer) ?? 0) + 1);
    const key = JSON.stringify([c.agentPayer, c.merchant]);
    perPair.set(key, [...(perPair.get(key) ?? []), c]);
  }
  const pairs: FlaggedPair[] = [];
  for (const list of perPair.values()) {
    const { agentPayer, merchant } = list[0]!;
    const total = perAgent.get(agentPayer)!;
    const share = list.length / total;
    const reasons: string[] = [];
    if (total >= CONCENTRATION_MIN_CLAIMS && share >= CONCENTRATION_SHARE)
      reasons.push(`${list.length} of ${total} paid duplicate claims of ${agentPayer} are at ${merchant}`);
    const times = list.map((c) => c.paidAt).sort((a, b) => a - b);
    for (let i = 0; i + BURST_COUNT - 1 < times.length; i++) {
      if (times[i + BURST_COUNT - 1]! - times[i]! <= BURST_WINDOW_MS) {
        reasons.push(`${BURST_COUNT} duplicate claims of ${agentPayer} at ${merchant} within ${BURST_WINDOW_MS / 3_600_000} h`);
        break;
      }
    }
    const refunded = list.filter((c) => c.refundedByMerchant).length;
    if (refunded > 0) reasons.push(`${refunded} paid duplicate claim(s) of ${agentPayer} also refunded by ${merchant} (double recovery)`);
    if (reasons.length) pairs.push({ agentPayer, merchant, claims: list.length, share, reasons });
  }
  return { flagged: pairs.length > 0, pairs, reasons: pairs.flatMap((p) => p.reasons) };
}
