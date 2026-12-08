/**
 * kuasa-cover v8 wrong-item notes: the shop signs, with its recorder's Ed25519 key, the sku it agreed to ship
 * (`kuasa-cart:v1` ‖ order ‖ sha256(sku)) and the sku it shipped (`kuasa-delivery:v1` ‖ order ‖ sha256(sku)). The
 * contract checks both under the key the insurer listed for that recorder; different skus are a wrong item (WI10).
 */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';

export type SkuNote = { sku: string; signature: string };
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const key = (privHex: string) => createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(privHex, 'hex')]), format: 'der', type: 'pkcs8' });

export const skuHash = (sku: string) => createHash('sha256').update(sku).digest('hex');
export const skuMessage = (tag: 'kuasa-cart:v1' | 'kuasa-delivery:v1', order: string, skuSha: string) => Buffer.concat([Buffer.from(tag), Buffer.from(order, 'hex'), Buffer.from(skuSha, 'hex')]);

export function signSkuNote(tag: 'kuasa-cart:v1' | 'kuasa-delivery:v1', order: string, sku: string, privHex: string): SkuNote {
  const h = skuHash(sku);
  return { sku: h, signature: sign(null, skuMessage(tag, order, h), key(privHex)).toString('hex') };
}

/** The raw 32-byte public key (hex) for a 32-byte Ed25519 private key (hex), as the contract stores it. */
export const ed25519Public = (privHex: string) => (createPublicKey(key(privHex)).export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');
