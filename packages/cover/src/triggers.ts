/**
 * Parametric triggers beyond the duplicate (detect.ts): each reads only anchored receipts plus one
 * named input, so anyone can recompute a detection. A detection routes a claim; the assessor decides.
 */
import type { SeenReceipt } from './detect.js';
import { DAY_MS } from './sla.js';

/**
 * Reason codes for these triggers. Not yet in @kuasa/core REASON_CODES (which the assessor accepts):
 * add them there before a detection is filed as a claim.
 */
export const TRIGGER_REASONS = { overspend: 'AM30', priceSpike: 'AM40', nonDelivery: 'ND10' } as const;
export type TriggerKind = keyof typeof TRIGGER_REASONS;
export type TriggerDetection = {
  trigger: TriggerKind; reason: string; owner: string; mandateId: string; merchant?: string;
  orders: string[]; amount: bigint; at: number; detail: string;
};

export const OVERSPEND_WINDOW_MS = DAY_MS;
export const PRICE_SPIKE_K = 3;
export const PRICE_SPIKE_MIN_PRIOR = 3;
/** Prior orders the median looks at: recent prices, not the merchant's whole history. */
export const PRICE_SPIKE_LOOKBACK = 10;
export const DELIVERY_DEADLINE_MS = 7 * DAY_MS;

const byTime = (rs: SeenReceipt[]) => [...rs].sort((a, b) => a.at - b.at);
const groupBy = (rs: SeenReceipt[], key: (r: SeenReceipt) => string | undefined) => {
  const m = new Map<string, SeenReceipt[]>();
  for (const r of byTime(rs)) {
    const k = key(r);
    if (k !== undefined) m.set(k, [...(m.get(k) ?? []), r]);
  }
  return m;
};
const merchantOf = (r: SeenReceipt) => (r.sender ? { merchant: r.sender } : {});

/**
 * An agent spent more than its mandate cap within a rolling window. caps: mandateId -> cap; mandates
 * without a cap are skipped. Each order is used in at most one detection.
 */
export function overspend(receipts: SeenReceipt[], caps: ReadonlyMap<string, bigint>, windowMs: number = OVERSPEND_WINDOW_MS): TriggerDetection[] {
  const out: TriggerDetection[] = [];
  for (const list of groupBy(receipts, (r) => (caps.has(r.mandateId) ? JSON.stringify([r.owner, r.mandateId]) : undefined)).values()) {
    const cap = caps.get(list[0]!.mandateId)!;
    let win: SeenReceipt[] = [];
    let sum = 0n;
    for (const r of list) {
      while (win.length && r.at - win[0]!.at > windowMs) sum -= win.shift()!.amount;
      win.push(r);
      sum += r.amount;
      if (sum <= cap) continue;
      out.push({ trigger: 'overspend', reason: TRIGGER_REASONS.overspend, owner: r.owner, mandateId: r.mandateId, orders: win.map((x) => x.order), amount: sum, at: r.at, detail: `spent ${sum} within ${windowMs / 3_600_000} h, cap ${cap}` });
      // ponytail: restart after a breach so orders are not reused; a sustained overspend yields one detection per refill
      win = [];
      sum = 0n;
    }
  }
  return out;
}

/** Bigint median, mean of the middle two for an even count. */
const median = (xs: bigint[]) => {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const h = s.length >> 1;
  return s.length % 2 ? s[h]! : (s[h - 1]! + s[h]!) / 2n;
};

/**
 * An order priced above k x the median of the same merchant's recent orders on the same mandate.
 * Needs minPrior prior orders; receipts with no recorder (merchant) are skipped.
 */
export function priceSpike(receipts: SeenReceipt[], k: number = PRICE_SPIKE_K, minPrior: number = PRICE_SPIKE_MIN_PRIOR): TriggerDetection[] {
  const out: TriggerDetection[] = [];
  const kc = BigInt(Math.round(k * 100)); // k in hundredths keeps the compare in bigint
  for (const list of groupBy(receipts, (r) => (r.sender ? JSON.stringify([r.sender, r.mandateId]) : undefined)).values()) {
    list.forEach((r, i) => {
      if (i < minPrior) return;
      const med = median(list.slice(Math.max(0, i - PRICE_SPIKE_LOOKBACK), i).map((x) => x.amount));
      if (r.amount * 100n <= kc * med) return;
      out.push({ trigger: 'priceSpike', reason: TRIGGER_REASONS.priceSpike, owner: r.owner, mandateId: r.mandateId, ...merchantOf(r), orders: [r.order], amount: r.amount, at: r.at, detail: `priced ${r.amount}, over ${k}x the recent median ${med}` });
    });
  }
  return out;
}

/**
 * A paid order with no delivery (merchant note or oracle report) by its deadline. deliveredAt:
 * order -> delivery time; a delivery after the deadline still counts as missed.
 */
export function nonDelivery(receipts: SeenReceipt[], deliveredAt: ReadonlyMap<string, number>, now: number, deadlineMs: number = DELIVERY_DEADLINE_MS): TriggerDetection[] {
  return byTime(receipts)
    .filter((r) => now > r.at + deadlineMs && !((deliveredAt.get(r.order) ?? Infinity) <= r.at + deadlineMs))
    .map((r) => ({ trigger: 'nonDelivery' as const, reason: TRIGGER_REASONS.nonDelivery, owner: r.owner, mandateId: r.mandateId, ...merchantOf(r), orders: [r.order], amount: r.amount, at: r.at + deadlineMs, detail: deliveredAt.has(r.order) ? 'delivered after the deadline' : 'no delivery by the deadline' }));
}
