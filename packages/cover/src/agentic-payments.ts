/**
 * Adapters from the other agent-payment protocols onto the same scope `scopeFromAp2Intent` returns,
 * plus the check that a Kuasa mandate sits inside it. Same rule as AP2: what Kuasa cannot enforce is
 * refused, never widened (no merchant allowlist, no usable expiry, a cap in a currency Kuasa does not pay).
 * Amounts in a scope are ISO 4217 minor units (EUR cents) with an upper-case currency.
 */
import type { Ap2Scope } from './ap2.js';

export type Money = { minor: number; currency: string };
/** Ap2Scope plus the spend caps these protocols carry and AP2 intents do not. */
export type PaymentScope = Ap2Scope & { maxPerOrder?: Money; maxTotal?: Money };
type Refused = { refused: string };
type Lookup = (merchant: string) => string | undefined;

function accounts(names: string[], lookup: Lookup, what: string): string[] | Refused {
  if (!names.length) return { refused: `${what} allows any merchant; Kuasa needs a merchant allowlist to insure it` };
  const out: string[] = [];
  for (const n of names) {
    const a = lookup(n);
    if (!a) return { refused: `no Concordium account known for merchant: ${n}` };
    out.push(a);
  }
  return out;
}
const money = (minor: number, currency: string): Money | Refused =>
  Number.isSafeInteger(minor) && minor > 0 && /^[A-Za-z]{3}$/.test(currency) ? { minor, currency: currency.toUpperCase() } : { refused: `invalid amount ${minor} ${currency}` };

/**
 * OpenAI/Stripe Agentic Commerce Protocol: the Delegate Payment request's `allowance`.
 * Spec: https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/blob/main/rfcs/rfc.delegate_payment.md (§3.5)
 * `max_amount` is minor units, `currency` lower-case ISO 4217, `expires_at` RFC 3339, `reason` only "one_time".
 */
export type AcpAllowance = { reason: 'one_time'; max_amount: number; currency: string; checkout_session_id: string; merchant_id: string; expires_at: string };

export function scopeFromAcpAllowance(a: AcpAllowance, merchantAccount: Lookup): PaymentScope | Refused {
  if (a.reason !== 'one_time') return { refused: `ACP allowance reason ${a.reason} is not supported (only one_time)` };
  const merchants = accounts(a.merchant_id ? [a.merchant_id] : [], merchantAccount, 'ACP allowance');
  if ('refused' in merchants) return merchants;
  const ms = Date.parse(a.expires_at);
  if (!Number.isFinite(ms)) return { refused: 'ACP expires_at is not a valid date' };
  const cap = money(a.max_amount, a.currency);
  if ('refused' in cap) return { refused: `ACP allowance: ${cap.refused}` };
  // one_time: the cap is the whole allowance, and the user confirmed this checkout session in the chat
  return { merchants, validUntil: Math.floor(ms / 1000), description: `ACP checkout session ${a.checkout_session_id}`, humanConfirmsEachCart: true, requiresRefundability: false, maxPerOrder: cap, maxTotal: cap };
}

/**
 * Visa Intelligent Commerce: one mandate of a purchase instruction (POST /vacp/v1/instructions).
 * Spec: https://developer.visa.com/api-reference/visa-intelligent-commerce/post-vacp-v1-instructions.md (MandateExtended)
 * Visa publishes the field names but not every unit: `declineThreshold.amount` is read as a decimal amount
 * in major units (e.g. "25.00"), `effectiveUntilTime` as Unix seconds. `merchantCategory` is not mapped:
 * Kuasa's categories are its own, and AP2 does not map them either.
 */
export type VisaMandate = {
  mandateId: string;
  declineThreshold: { amount: string | number; currencyCode: string };
  effectiveUntilTime: number | string;
  merchantCategory?: string;
  preferredMerchantName?: string;
  recurringFrequency?: 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  description?: string;
};

export function scopeFromVisaMandate(m: VisaMandate, merchantAccount: Lookup): PaymentScope | Refused {
  const names = (m.preferredMerchantName ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const merchants = accounts(names, merchantAccount, 'Visa mandate (no preferredMerchantName)');
  if ('refused' in merchants) return merchants;
  const until = Number(m.effectiveUntilTime);
  if (!Number.isSafeInteger(until) || until <= 0) return { refused: 'Visa effectiveUntilTime is not a Unix time' };
  const major = Number(m.declineThreshold?.amount);
  const cap = money(Math.round(major * 100), m.declineThreshold?.currencyCode ?? '');
  if ('refused' in cap) return { refused: `Visa declineThreshold: ${cap.refused}` };
  // ponytail: assumes a 2-decimal currency (EUR, USD); JPY-style currencies would need the ISO exponent
  return { merchants, validUntil: until, description: m.description ?? `Visa mandate ${m.mandateId}`, humanConfirmsEachCart: false, requiresRefundability: false, maxPerOrder: cap };
}

/**
 * Mastercard Agent Pay: the L2 mandate of a Verifiable Intent credential (SD-JWT), with its disclosures
 * already verified and decoded by the caller. Mastercard's own Agent Pay API reference is behind its
 * developer portal; the open Verifiable Intent spec is public and these are its documented control fields:
 * https://github.com/agent-intent/verifiable-intent/blob/main/spec/constraints.md
 * https://github.com/agent-intent/verifiable-intent/blob/main/spec/credential-format.md
 * Amounts are minor units. `exp` is the JWT expiry (Unix seconds). Immediate mandates (vct without
 * ".open") carry final values in `payment_amount`; autonomous ones carry `constraints`.
 */
type VIParty = { id?: string; name: string; website?: string };
export type VIConstraint =
  | { type: 'mandate.checkout.allowed_merchants'; allowed: VIParty[] }
  | { type: 'mandate.payment.allowed_payees'; allowed: VIParty[] }
  | { type: 'mandate.checkout.line_items'; items: { id: string; acceptable_items: { id: string; title: string }[]; quantity?: number }[]; match_mode?: string }
  | { type: 'mandate.payment.amount_range'; currency: string; min?: number; max?: number }
  | { type: 'mandate.payment.budget'; currency: string; min?: number; max: number }
  | { type: string; [k: string]: unknown };
export type MastercardIntent = {
  exp: number;
  mandates: { vct: string; constraints?: VIConstraint[]; payment_amount?: { currency: string; amount: number }; payee?: VIParty; merchant?: VIParty; description?: string }[];
};

export function scopeFromMastercardIntent(vi: MastercardIntent, merchantAccount: Lookup): PaymentScope | Refused {
  const all = vi.mandates.flatMap((m) => m.constraints ?? []);
  const find = <T extends VIConstraint['type']>(t: T) => all.find((c) => c.type === t) as Extract<VIConstraint, { type: T }> | undefined;
  const immediate = vi.mandates.find((m) => !m.vct.includes('.open'));
  // the payee is who receives the money, i.e. the Concordium account; fall back to the merchant list
  const parties = find('mandate.payment.allowed_payees')?.allowed ?? find('mandate.checkout.allowed_merchants')?.allowed
    ?? vi.mandates.flatMap((m) => [m.payee ?? m.merchant].filter((p): p is VIParty => !!p));
  const keys = parties.map((p) => (p.id && merchantAccount(p.id) ? p.id : p.name)); // id if known, else name
  const merchants = accounts(keys, merchantAccount, 'Mastercard intent');
  if ('refused' in merchants) return merchants;
  if (!Number.isSafeInteger(vi.exp) || vi.exp <= 0) return { refused: 'Mastercard intent exp is not a Unix time' };
  const range = find('mandate.payment.amount_range');
  const budget = find('mandate.payment.budget');
  const fixed = immediate?.payment_amount;
  const per = fixed ? money(fixed.amount, fixed.currency) : range?.max !== undefined ? money(range.max, range.currency) : undefined;
  if (per && 'refused' in per) return { refused: `Mastercard intent: ${per.refused}` };
  const total = budget ? money(budget.max, budget.currency) : undefined;
  if (total && 'refused' in total) return { refused: `Mastercard intent: ${total.refused}` };
  const skus = find('mandate.checkout.line_items')?.items.flatMap((i) => i.acceptable_items.map((a) => a.id)) ?? [];
  return {
    merchants, validUntil: vi.exp, description: vi.mandates.find((m) => m.description)?.description ?? 'Mastercard Agent Pay intent',
    humanConfirmsEachCart: !!immediate, requiresRefundability: false,
    ...(skus.length ? { skus } : {}), ...(per ? { maxPerOrder: per } : {}), ...(total ? { maxTotal: total } : {}),
  };
}

/**
 * Why a Kuasa mandate is broader than the scope, or null if it sits inside. Kuasa pays in EUDemo
 * (a EUR token, 6 decimals), so a cap in another currency cannot be compared and is refused.
 */
export function mandateOutsideScope(scope: PaymentScope, m: { merchants?: string[]; validUntilMs: number; maxPerOrder: bigint; maxTotal: bigint; asset: string }): string | null {
  if (!m.merchants?.length || m.merchants.some((x) => !scope.merchants.includes(x))) return 'the Kuasa mandate is broader than the payment intent (it allows merchants the user did not name)';
  if (m.validUntilMs > scope.validUntil * 1000) return 'the Kuasa mandate outlives the payment intent (expiry)';
  for (const [name, cap, have] of [['per-order cap', scope.maxPerOrder, m.maxPerOrder], ['total budget', scope.maxTotal, m.maxTotal]] as const) {
    if (!cap) continue;
    if (cap.currency !== 'EUR' || m.asset === 'CCD') return `the payment intent's ${name} is in ${cap.currency}; Kuasa can only compare EUR caps with an EUDemo mandate`;
    if (have > BigInt(cap.minor) * 10_000n) return `the Kuasa mandate's ${name} is above the payment intent's (${cap.minor / 100} EUR)`;
  }
  return null;
}
