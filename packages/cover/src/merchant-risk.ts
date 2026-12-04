/**
 * Merchant risk from on-chain history: dispute, refund and paid wrong-item rates, each smoothed toward a
 * pool prior ((events + prior * m) / (orders + m)), so a merchant with no history is exactly neutral and
 * a few events on few orders move it only a little.
 */

/**
 * Pseudo-orders of prior weight: a merchant's own rates carry half the weight after this many orders.
 * 100 because the events are rare (1% disputes = 1 expected per 100 orders): a smaller weight lets one
 * dispute on a handful of orders swing the price.
 */
export const MERCHANT_PRIOR_ORDERS = 100;
export const MERCHANT_PRIOR = { dispute: 0.01, refund: 0.03, wrongItem: 0.005 } as const;
/** Weights of each rate in the score: a paid wrong-item claim is the insurer's direct loss. */
export const MERCHANT_WEIGHTS = { dispute: 0.3, refund: 0.2, wrongItem: 0.5 } as const;
export const MERCHANT_MULTIPLIER_MIN = 0.8;
export const MERCHANT_MULTIPLIER_MAX = 2.5;
/** A smoothed rate this many times its prior is named in the reasons. */
export const MERCHANT_REASON_RATIO = 1.5;

export type MerchantHistory = { orders: number; disputes: number; refunds: number; wrongItemClaimsPaid: number };
/** score: 0 clean .. 0.5 neutral .. 1 bad. multiplier: premium factor for orders at this merchant. */
export type MerchantRisk = { score: number; multiplier: number; reasons: string[] };

export function merchantRisk(h: MerchantHistory): MerchantRisk {
  const cnt = (x: number) => Math.max(0, Math.floor(x) || 0);
  const ev = { dispute: cnt(h.disputes), refund: cnt(h.refunds), wrongItem: cnt(h.wrongItemClaimsPaid) };
  const n = Math.max(cnt(h.orders), ev.dispute, ev.refund, ev.wrongItem); // every event implies an order
  const m = MERCHANT_PRIOR_ORDERS;
  const reasons: string[] = [];
  let ratio = 0; // weighted smoothed rate / prior; 1 = pool average
  for (const key of ['dispute', 'refund', 'wrongItem'] as const) {
    const r = (ev[key] + MERCHANT_PRIOR[key] * m) / (n + m) / MERCHANT_PRIOR[key];
    ratio += MERCHANT_WEIGHTS[key] * r;
    if (r >= MERCHANT_REASON_RATIO) reasons.push(`${key} rate ${ev[key]}/${n} orders is ${r.toFixed(1)}x the pool after smoothing`);
  }
  if (n < m) reasons.push(`only ${n} order(s) on record: priced near neutral`);
  else if (ratio <= 1 / MERCHANT_REASON_RATIO) reasons.push(`clean record over ${n} orders`);
  const multiplier = Math.min(MERCHANT_MULTIPLIER_MAX, Math.max(MERCHANT_MULTIPLIER_MIN, ratio));
  return { score: ratio / (ratio + 1), multiplier, reasons };
}
