import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mandateOutsideScope, scopeFromAcpAllowance, scopeFromMastercardIntent, scopeFromVisaMandate, type PaymentScope } from '../src/agentic-payments.js';

const accounts: Record<string, string> = { acme: 'ACC_SHOP', 'Kuasa demo shop': 'ACC_SHOP', 'mc-acme-01': 'ACC_SHOP' };
const look = (m: string) => accounts[m];
const refused = (s: object) => (s as { refused: string }).refused;
const ok = (s: PaymentScope | { refused: string }) => { assert.ok(!('refused' in s), refused(s)); return s as PaymentScope; };

// ACP delegate_payment request example (rfc.delegate_payment.md §8.1), currency switched to EUR
const allowance = { reason: 'one_time' as const, max_amount: 2000, currency: 'eur', checkout_session_id: 'csn_01HV3P3', merchant_id: 'acme', expires_at: '2025-10-09T07:20:50.52Z' };

test('ACP allowance -> scope: one merchant, expiry, cap in minor units', () => {
  const s = ok(scopeFromAcpAllowance(allowance, look));
  assert.deepEqual(s.merchants, ['ACC_SHOP']);
  assert.equal(s.validUntil, Math.floor(Date.parse(allowance.expires_at) / 1000));
  assert.deepEqual(s.maxPerOrder, { minor: 2000, currency: 'EUR' });
  assert.equal(s.humanConfirmsEachCart, true);
  assert.match(refused(scopeFromAcpAllowance({ ...allowance, merchant_id: 'evil' }, look)), /evil/);
  assert.match(refused(scopeFromAcpAllowance({ ...allowance, expires_at: 'soon' }, look)), /expires_at/);
  assert.match(refused(scopeFromAcpAllowance({ ...allowance, max_amount: -1 }, look)), /invalid amount/);
});

const visa = { mandateId: 'm-1', declineThreshold: { amount: '25.00', currencyCode: 'EUR' }, effectiveUntilTime: 1_800_000_000, merchantCategory: '5411', preferredMerchantName: 'Kuasa demo shop' };

test('Visa Intelligent Commerce mandate -> scope', () => {
  const s = ok(scopeFromVisaMandate(visa, look));
  assert.deepEqual(s.merchants, ['ACC_SHOP']);
  assert.equal(s.validUntil, 1_800_000_000);
  assert.deepEqual(s.maxPerOrder, { minor: 2500, currency: 'EUR' });
  assert.match(refused(scopeFromVisaMandate({ ...visa, preferredMerchantName: undefined }, look)), /any merchant/);
  assert.match(refused(scopeFromVisaMandate({ ...visa, preferredMerchantName: 'Kuasa demo shop, Other' }, look)), /Other/);
  assert.match(refused(scopeFromVisaMandate({ ...visa, effectiveUntilTime: 'later' }, look)), /effectiveUntilTime/);
});

const mc = {
  exp: 1_800_000_000,
  mandates: [
    { vct: 'mandate.checkout.open.1', constraints: [
      { type: 'mandate.checkout.allowed_merchants', allowed: [{ id: 'mc-acme-01', name: 'Acme', website: 'https://acme.example' }] },
      { type: 'mandate.checkout.line_items', items: [{ id: 'l1', acceptable_items: [{ id: '/shop/groceries/bread', title: 'Bread' }], quantity: 1 }] },
    ] },
    { vct: 'mandate.payment.open.1', constraints: [
      { type: 'mandate.payment.amount_range', currency: 'EUR', max: 3000 },
      { type: 'mandate.payment.budget', currency: 'EUR', max: 10000 },
    ] },
  ],
};

test('Mastercard Agent Pay (Verifiable Intent) autonomous mandate -> scope with SKUs and caps', () => {
  const s = ok(scopeFromMastercardIntent(mc, look));
  assert.deepEqual(s.merchants, ['ACC_SHOP']);
  assert.equal(s.validUntil, 1_800_000_000);
  assert.deepEqual(s.skus, ['/shop/groceries/bread']);
  assert.deepEqual(s.maxPerOrder, { minor: 3000, currency: 'EUR' });
  assert.deepEqual(s.maxTotal, { minor: 10000, currency: 'EUR' });
  assert.equal(s.humanConfirmsEachCart, false);
  const immediate = { exp: 1_800_000_000, mandates: [{ vct: 'mandate.payment.1', payee: { name: 'Acme', id: 'mc-acme-01' }, payment_amount: { currency: 'EUR', amount: 2799 } }] };
  const i = ok(scopeFromMastercardIntent(immediate, look));
  assert.deepEqual(i.maxPerOrder, { minor: 2799, currency: 'EUR' });
  assert.equal(i.humanConfirmsEachCart, true);
  assert.match(refused(scopeFromMastercardIntent({ exp: 1, mandates: [{ vct: 'mandate.payment.open.1', constraints: [] }] }, look)), /any merchant/);
});

test('a Kuasa mandate must sit inside the scope: merchants, expiry, caps', () => {
  const s = ok(scopeFromMastercardIntent(mc, look));
  const m = { merchants: ['ACC_SHOP'], validUntilMs: 1_700_000_000_000, maxPerOrder: 30_000_000n, maxTotal: 100_000_000n, asset: 'EUDemo' };
  assert.equal(mandateOutsideScope(s, m), null);
  assert.match(mandateOutsideScope(s, { ...m, merchants: ['ACC_SHOP', 'ACC_X'] })!, /merchants/);
  assert.match(mandateOutsideScope(s, { ...m, validUntilMs: 1_900_000_000_000 })!, /outlives/);
  assert.match(mandateOutsideScope(s, { ...m, maxPerOrder: 30_000_001n })!, /per-order cap/);
  assert.match(mandateOutsideScope(s, { ...m, maxTotal: 100_000_001n })!, /total budget/);
  assert.match(mandateOutsideScope({ ...s, maxPerOrder: { minor: 3000, currency: 'USD' } }, m)!, /USD/);
});
