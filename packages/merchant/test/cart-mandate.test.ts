import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { type CartContents, shippedOutsideCart } from '@kuasa/core';
import { signCartMandate, verifyCartMandate } from '../src/delivery.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const b64u = (s: string) => Buffer.from(s, 'base64url').toString('hex');
const priv = b64u(privateKey.export({ format: 'jwk' }).d!);
const pub = b64u(publicKey.export({ format: 'jwk' }).x!);
const SHOP = AccountAddress.fromBuffer(new Uint8Array(32).fill(4).buffer).address;
const OTHER = AccountAddress.fromBuffer(new Uint8Array(32).fill(5).buffer).address;
const accountInfo = async (a: AccountAddress.Type) => ({
  accountAddress: a, accountThreshold: 1,
  accountCredentials: { 0: { v: 0, value: { type: 'normal', contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: a.address === SHOP ? pub : '00'.repeat(32) } } } } } } },
}) as never;

const item = (label: string, value: number) => ({ label, amount: { currency: 'EUR', value } });
const contents: CartContents = {
  id: 'order-17', user_cart_confirmation_required: false, cart_expiry: '2027-01-01T00:00:00Z', merchant_name: 'Kuasa demo shop',
  payment_request: { method_data: [{ supported_methods: 'x402' }], details: { id: 'order-17', display_items: [item('/shop/wine/rioja', 24)], total: item('Total', 24) } },
};

test('a merchant-signed AP2 Cart Mandate verifies for its recorder only and is tamper-evident', async () => {
  const cart = await signCartMandate(contents, SHOP, buildBasicAccountSigner(priv));
  assert.equal(await verifyCartMandate(cart, SHOP, accountInfo), true);
  assert.equal(await verifyCartMandate(cart, OTHER, accountInfo), false, 'bound to the signer');
  const swapped = { ...cart, contents: { ...contents, payment_request: { ...contents.payment_request, details: { ...contents.payment_request.details, display_items: [item('/shop/vape/mint', 24)] } } } };
  assert.equal(await verifyCartMandate(swapped, SHOP, accountInfo), false, 'line items cannot be changed after signing');
  assert.equal(await verifyCartMandate({ contents }, SHOP, accountInfo), false, 'unsigned');
});

test('WI10 check: shipped differs from every signed line item', () => {
  assert.equal(shippedOutsideCart(contents, '/shop/vape/mint'), true);
  assert.equal(shippedOutsideCart(contents, '/shop/wine/rioja'), false);
});
