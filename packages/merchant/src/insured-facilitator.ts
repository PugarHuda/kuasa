/**
 * Insured x402 facilitator, pure part: the per-payment cover record a facilitator attaches to a settle response.
 * The record is signed with an Ed25519 key so an insurer can later honour it (verifyCoverRecord with that key).
 * Server: scripts/insured-facilitator.ts.
 */
import { createHash, createPublicKey, type KeyObject, sign, verify } from 'node:crypto';
import { canonicalJson } from '@kuasa/core';

/** Key of the cover record in SettleResponse.extensions (forwarded to the buyer in PAYMENT-RESPONSE). */
export const COVER_EXTENSION = 'kuasa-cover';

export const COVER_TERMS = ['AM10 duplicate order', 'AM20 outside intent', 'WI10 wrong item', 'ML10 merchant loss'];
/** Added to a cover's terms only when the seller opts in (paymentRequirements.extra.kuasaService: true): the payment buys a service from another agent. */
export const SERVICE_TERM = 'SD10 service not delivered';
/** Agent-to-agent service cover (SD10): the seller confirms delivery within this window, or the buyer is owed the payment back. */
export const SERVICE_DELIVERY_MS = 10 * 60_000;

export interface CoverRecord {
  v: 1;
  coverId: string;
  /** Atomic units of `asset`, like `amount`. */
  premium: string;
  paidBy: 'merchant';
  merchant: string;
  payer: string;
  network: string;
  asset: string;
  amount: string;
  transaction: string;
  issuedAt: number;
  terms: { covers: string[]; limit: string; validUntil: number; insurer: string };
}

export interface SignedCoverRecord { record: CoverRecord; alg: 'Ed25519'; publicKey: string; sig: string }

/** One payment = one cover: the id is derived from the settled transaction, so a retried /settle is the same cover. */
export const coverIdOf = (network: string, transaction: string) =>
  createHash('sha256').update(`kuasa-cover-id:v1:${network}:${transaction}`).digest('hex');

export const coverMessage = (r: CoverRecord) => Buffer.from(`kuasa-cover-record:v1:${canonicalJson(r)}`);

export function coverRecord(p: {
  requirements: { network: string; asset: string; amount: string; payTo: string };
  settle: { transaction: string; payer?: string };
  premium: bigint;
  insurer: string;
  now: number;
  /** Cover window after payment (ms). */
  validFor?: number;
  /** Agent-to-agent service: SD10 (not delivered) is covered too. */
  service?: boolean;
}): CoverRecord {
  const { network, asset, amount, payTo } = p.requirements;
  return {
    v: 1, coverId: coverIdOf(network, p.settle.transaction), premium: p.premium.toString(), paidBy: 'merchant',
    merchant: payTo, payer: p.settle.payer ?? '', network, asset, amount, transaction: p.settle.transaction, issuedAt: p.now,
    terms: { covers: p.service ? [...COVER_TERMS, SERVICE_TERM] : COVER_TERMS, limit: amount, validUntil: p.now + (p.validFor ?? 30 * 86_400_000), insurer: p.insurer },
  };
}

export const publicKeyHex = (key: KeyObject) =>
  Buffer.from(createPublicKey(key).export({ format: 'der', type: 'spki' })).subarray(-32).toString('hex');

export function signCoverRecord(record: CoverRecord, privateKey: KeyObject): SignedCoverRecord {
  return { record, alg: 'Ed25519', publicKey: publicKeyHex(privateKey), sig: sign(null, coverMessage(record), privateKey).toString('base64url') };
}

/** True iff `trustedPublicKey` (32-byte hex, the facilitator's published key) signed this exact record. */
export function verifyCoverRecord(s: SignedCoverRecord, trustedPublicKey: string): boolean {
  if (s.alg !== 'Ed25519' || s.publicKey !== trustedPublicKey || !/^[0-9a-f]{64}$/.test(trustedPublicKey)) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(trustedPublicKey, 'hex')]), format: 'der', type: 'spki' });
    return verify(null, coverMessage(s.record), key, Buffer.from(s.sig, 'base64url'));
  } catch {
    return false;
  }
}

/** The settle response with the signed cover added under extensions[COVER_EXTENSION]; failed settlements are left as they are. */
export function attachCover<T extends { success: boolean; extensions?: Record<string, unknown> }>(settle: T, cover: SignedCoverRecord): T {
  return settle.success ? { ...settle, extensions: { ...settle.extensions, [COVER_EXTENSION]: cover } } : settle;
}

/** Buyer side: the signed cover in a settle response (decoded PAYMENT-RESPONSE), if any. */
export const coverOf = (settle: { extensions?: Record<string, unknown> }) =>
  settle.extensions?.[COVER_EXTENSION] as SignedCoverRecord | undefined;
