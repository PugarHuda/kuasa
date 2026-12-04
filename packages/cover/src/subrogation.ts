/**
 * Subrogation for WI10 (wrong item): once the insurer pays the holder, it takes over the holder's right
 * to recover the loss from the merchant who shipped the wrong item. The recovery rate feeds pricing.
 */
import { canonicalJson, sha256Hex } from '@kuasa/core';
import { DAY_MS } from './sla.js';

export const SUBROGATION_DUE_MS = 7 * DAY_MS;

export type SubrogationInput = { claimId: string | bigint; order: string; merchant: string; paid: bigint; paidAt: number };
export type SubrogationDemand = { id: string; reason: 'WI10'; claimId: string; order: string; merchant: string; paid: bigint; paidAt: number; dueAt: number };
export type SubrogationStatus = 'open' | 'recovered' | 'overdue';

/** id = sha256 of the canonical demand fields, so the same paid claim always yields the same demand. */
export async function subrogationDemand(x: SubrogationInput, dueMs: number = SUBROGATION_DUE_MS): Promise<SubrogationDemand> {
  const fields = { reason: 'WI10' as const, claimId: String(x.claimId), order: x.order, merchant: x.merchant, paid: x.paid, paidAt: x.paidAt, dueAt: x.paidAt + dueMs };
  const id = await sha256Hex(canonicalJson({ v: 1, ...fields, paid: x.paid.toString() })); // canonicalJson cannot take a bigint
  return { id, ...fields };
}

/** recoveredTx: the merchant's repayment transaction, once seen. */
export function settleSubrogation(demand: SubrogationDemand, recoveredTx: string | undefined, now: number): SubrogationStatus {
  return recoveredTx ? 'recovered' : now > demand.dueAt ? 'overdue' : 'open';
}

/** Share of resolved (recovered or overdue) demanded amount actually recovered; 0 when none resolved. */
export function recoveryRate(demands: { paid: bigint; status: SubrogationStatus }[]): number {
  let rec = 0n;
  let all = 0n;
  for (const d of demands) {
    if (d.status === 'open') continue;
    all += d.paid;
    if (d.status === 'recovered') rec += d.paid;
  }
  return all === 0n ? 0 : Number((rec * 1_000_000n) / all) / 1_000_000;
}
