import type { ClaimKind } from './cover.js';
import { canonicalJson, sha256Hex } from './mandate.js';

/**
 * Claim reason codes, modelled on card-network chargeback reason codes: the on-chain claim kind
 * says who bears the loss, the reason code says what went wrong and which evidence proves it.
 */
export const REASON_CODES = {
  'AM10': { kind: 'AgentMistake', label: 'duplicate order', evidence: 'two on-chain receipts from the same merchant: same amount, different payments, within 10 minutes' },
  'AM20': { kind: 'AgentMistake', label: 'outside the user intent (e.g. prompt injection)', evidence: 'merchant-signed delivery note for an item the policy’s AP2 intent does not list' },
  'WI10': { kind: 'WrongItem', label: 'wrong item shipped', evidence: 'merchant-signed delivery note: shipped item differs from the ordered item' },
  'ML10': { kind: 'MerchantLoss', label: 'merchant harmed by the insured agent', evidence: 'one receipt and an incident on the mandate' },
} as const satisfies Record<string, { kind: ClaimKind; label: string; evidence: string }>;
export type ReasonCode = keyof typeof REASON_CODES;

export const defaultReason = (kind: ClaimKind): ReasonCode => (kind === 'AgentMistake' ? 'AM10' : kind === 'WrongItem' ? 'WI10' : 'ML10');

/**
 * What a merchant packed and shipped for one paid order. It is signed by the account that recorded
 * the order's receipt on-chain (a recorder the mandate authorised), so the note is tied to the chain.
 */
export type DeliveryNote = { v: 1; order: string; paymentTx: string; ordered: string; shipped: string; at: number };
export type SignedDeliveryNote = { note: DeliveryNote; signer: string; sig: unknown };
/**
 * An independent delivery oracle's report (Etherisc-style parametric data): a carrier or tracking service, not
 * the merchant, says whether the order arrived. Signed by the oracle's Concordium account; insurers list the
 * oracles they trust.
 */
export type OracleReport = { v: 1; order: string; paymentTx: string; status: 'delivered' | 'not-delivered'; at: number };
export type SignedOracleReport = { report: OracleReport; oracle: string; sig: unknown };
export const oracleMessage = (r: OracleReport) => `kuasa-delivery-oracle:v1:${canonicalJson(r)}`;
export const deliveryMessage = (n: DeliveryNote) => `kuasa-delivery:v1:${canonicalJson(n)}`;

/**
 * AP2 Cart Mandate (https://github.com/google-agentic-commerce/AP2, types/mandate.py): the cart the merchant
 * offered and the user's agent accepted. `payment_request` follows W3C PaymentRequest; its `details.display_items`
 * are the line items. In AP2 `merchant_authorization` is a merchant JWT over `contents`; Kuasa's form is the
 * merchant's Concordium account signature over `cartMessage(contents)` (see signCartMandate in @kuasa/merchant).
 * Kuasa's shop uses the order id as `contents.id` and the item path (e.g. /shop/wine/rioja) as the line label.
 */
export type CartItem = { label: string; amount: { currency: string; value: number } };
export type CartContents = {
  id: string; user_cart_confirmation_required: boolean; cart_expiry: string; merchant_name: string;
  payment_request: { method_data: unknown[]; details: { id: string; display_items: CartItem[]; total: CartItem }; [k: string]: unknown };
};
export type CartMandate = { contents: CartContents; merchant_authorization?: string };
export const cartMessage = (c: CartContents) => `kuasa-ap2-cart:v1:${canonicalJson(c)}`;
/** The line items a cart lists (refund or discount lines with a negative amount are not items). */
export const cartItems = (c: CartContents) => c.payment_request.details.display_items.filter((i) => i.amount.value >= 0).map((i) => i.label);
/** WI10 against a signed cart: true iff what was shipped is none of the cart's line items. */
export const shippedOutsideCart = (c: CartContents, shipped: string) => !cartItems(c).includes(shipped);

/** The claim's off-chain evidence; its sha256 is the claim's on-chain `evidence` field. */
/**
 * AM20 ("the agent did not mean to buy this", e.g. after a prompt injection): the sha256 of the agent's own trace of the
 * conversation that led to the purchase. Committed on-chain with the rest of the evidence when the claim is filed, so
 * the transcript the owner shows the human deciding later cannot be rewritten; the transcript itself stays private.
 */
export type AgentTrace = { sha256: string; turns?: number; uri?: string };
export type ClaimEvidence = { v: 2; reason: ReasonCode; paymentTxs: string[]; note: string; delivery?: SignedDeliveryNote[]; cart?: CartMandate[]; oracle?: SignedOracleReport[]; trace?: AgentTrace };
export const evidenceHash = (e: ClaimEvidence) => sha256Hex(canonicalJson(e));
