/**
 * x402 `upto` on Concordium: pay for what was used, up to a maximum the buyer signed.
 *
 * On EVM, `upto` rests on an allowance (Permit2): the facilitator pulls the amount used. Concordium has no
 * allowance for a PLT and a signed transfer carries one fixed amount, so here the buyer signs the transfer of
 * the maximum (the `exact` payload, unchanged), the seller reports the amount used (x402
 * `setSettlementOverrides`), and the facilitator settles the maximum and at once sends the unused part back
 * from the seller's account, in the same settle call. The buyer never pays more than the maximum it signed;
 * what it can lose is the refund, if the seller's account cannot send it. That gap is what Kuasa insures:
 * the settle response carries the refund owed (`extensions.upto`), and a refund that did not happen is a
 * claim against the seller's cover (term UP10), like SD10 for a service not delivered.
 *
 * The wrappers are structural (no @x402 import): they wrap the `exact` client, server and facilitator
 * schemes of @x402/concordium.
 */

export const UPTO = 'upto';
/** Cover term added to an `upto` payment: the unused part of the maximum was not sent back. */
export const UPTO_TERM = 'UP10 unused upto balance not refunded';

type Req = { scheme: string; network: string; asset: string; amount: string; payTo: string; extra?: Record<string, unknown> } & Record<string, unknown>;
type Payload = { x402Version: number; accepted: Req; payload: unknown } & Record<string, unknown>;
type Settle = { success: boolean; transaction: string; network: string; payer?: string; amount?: string; errorReason?: string; extensions?: Record<string, unknown> } & Record<string, unknown>;

const asExact = <T extends { scheme: string }>(r: T): T => ({ ...r, scheme: 'exact' });

/** What the buyer is owed back: the maximum it signed minus what the seller says it used (never negative, never above the maximum). */
export function uptoRefund(max: bigint, used: bigint): bigint {
  if (used < 0n || used > max) throw new Error(`used ${used} is outside 0..${max}`);
  return max - used;
}

export type UptoSettlement = { max: string; used: string; refund: string; refundTx?: string; refundError?: string };

/** Client side: the buyer signs the `exact` transfer of the maximum. Its own spend policy sees the maximum. */
export class UptoClient {
  readonly scheme = UPTO;
  constructor(private exact: { createPaymentPayload(v: number, r: never, c?: never): Promise<unknown> }) {}
  createPaymentPayload(v: number, r: Req, c?: unknown) {
    return this.exact.createPaymentPayload(v, asExact(r) as never, c as never) as Promise<never>;
  }
}

/** Resource-server side: prices exactly like `exact` (the price is the maximum). */
export function uptoServer<S extends object>(exact: S): S & { scheme: string } {
  return new Proxy(exact, { get: (t, k, r) => (k === 'scheme' ? UPTO : Reflect.get(t, k, r)) }) as S & { scheme: string };
}

/** Sends `amount` of `asset` back to the buyer `to`, signed for the seller (`seller`, the payTo of the payment). */
export type Refunder = (to: string, amount: bigint, asset: string, ref: string, seller: string) => Promise<string>;

/**
 * Facilitator side. `verify` checks the signed maximum like `exact`. `settle` gets the requirements with the
 * amount used (x402 applies the seller's override), settles the signed maximum, then refunds the rest with
 * `refund`, which signs for the seller (payTo): the seller delegates its refunds to its facilitator.
 */
export class UptoFacilitator {
  readonly scheme = UPTO;
  readonly caipFamily = 'ccd:*';
  constructor(
    private exact: {
      verify(p: never, r: never, c?: never): Promise<{ isValid: boolean; payer?: string }>;
      settle(p: never, r: never, c?: never): Promise<Settle>;
      getExtra(n: string): Record<string, unknown> | undefined;
      getSigners(n: string): string[];
    },
    private refund: Refunder,
    /** the seller accounts whose refunds this facilitator may sign */
    private sellers: Set<string>,
  ) {}
  getExtra = (n: string) => this.exact.getExtra(n);
  getSigners = (n: string) => this.exact.getSigners(n);

  async verify(p: Payload, r: Req, c?: unknown) {
    if (!this.sellers.has(r.payTo)) return { isValid: false, invalidReason: 'upto_unsupported_seller', payer: undefined };
    // the buyer signed the maximum it accepted: verify against that, not against an amount the seller lowered
    return this.exact.verify({ ...p, accepted: asExact(p.accepted) } as never, asExact({ ...r, amount: p.accepted.amount }) as never, c as never);
  }

  async settle(p: Payload, r: Req, c?: unknown): Promise<Settle> {
    const max = BigInt(p.accepted.amount);
    let refund: bigint;
    try { refund = uptoRefund(max, BigInt(r.amount)); } catch (e) {
      return { success: false, transaction: '', network: r.network, errorReason: 'upto_invalid_amount', errorMessage: (e as Error).message };
    }
    if (!this.sellers.has(r.payTo) || r.payTo !== p.accepted.payTo) return { success: false, transaction: '', network: r.network, errorReason: 'upto_unsupported_seller' };
    const s = await this.exact.settle({ ...p, accepted: asExact(p.accepted) } as never, asExact({ ...r, amount: p.accepted.amount }) as never, c as never);
    if (!s.success) return s;
    const upto: UptoSettlement = { max: String(max), used: r.amount, refund: String(refund) };
    if (refund > 0n) {
      try { upto.refundTx = await this.refund(s.payer ?? '', refund, r.asset, s.transaction, r.payTo); }
      catch (e) { upto.refundError = (e as Error).message.slice(0, 200); } // the payment stands; the refund is owed (UP10)
    }
    return { ...s, amount: r.amount, extensions: { ...(s.extensions ?? {}), upto } };
  }
}
