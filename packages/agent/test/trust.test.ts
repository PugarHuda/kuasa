import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountAddress } from '@concordium/web-sdk';
import { KuasaAgent } from '../src/client.js';

const addr = (n: number) => AccountAddress.fromBuffer(new Uint8Array(32).fill(n).buffer).address;
const [PAYER, SHOP, OTHER] = [addr(2), addr(3), addr(9)];
const card = { name: 'shop', kuasa: { payTo: SHOP, agentToken: 'ab' } };

function agent(a: { owner: string; active: boolean } | null, c: unknown = card) {
  return new KuasaAgent({
    shopUrl: 'http://localhost:4021', mandateUrl: 'http://localhost:4021/m.json', payer: PAYER, payerKey: '11'.repeat(32),
    scope: { asset: 'EUDemo', maxPerOrder: '50000000', merchants: [SHOP] },
    agents: { agentOf: async () => a },
    fetchJson: async () => c,
  });
}

test('refuses shop whose payTo has no active agent', async () => {
  assert.equal(await agent({ owner: SHOP, active: true }).verifyShop(), null);
  assert.match((await agent(null).verifyShop())!, /not registered/);
  assert.match((await agent({ owner: SHOP, active: false }).verifyShop())!, /not active/);
  assert.match((await agent({ owner: OTHER, active: true }).verifyShop())!, /not owned/);
  assert.match((await agent({ owner: SHOP, active: true }, {}).verifyShop())!, /agent card/);
});

test('payment-time policy only pays the verified payTo for that counterparty', async () => {
  const { paymentAllowed } = await import('../src/client.js');
  const scope = { asset: 'EUDemo', maxPerOrder: '50000000', merchants: [SHOP, OTHER] };
  const req = (payTo: string) => ({ network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', asset: 'EUDemo', amount: '24000000', payTo });
  assert.equal(paymentAllowed(scope, SHOP, req(SHOP)), true);
  assert.equal(paymentAllowed(scope, SHOP, req(OTHER)), false, 'another allow-listed merchant is not the verified shop');
  assert.equal(paymentAllowed(scope, undefined, req(SHOP)), false, 'fail closed without a verified counterparty');
});

test('insurer payments must match the quoted premium exactly', async () => {
  const { paymentAllowed } = await import('../src/client.js');
  const scope = { asset: 'EUDemo', maxPerOrder: '50000000', merchants: [SHOP] };
  const req = (amount: string) => ({ network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', asset: 'EUDemo', amount, payTo: SHOP });
  assert.equal(paymentAllowed(scope, SHOP, req('1749600'), 1749600n), true);
  assert.equal(paymentAllowed(scope, SHOP, req('1749601'), 1749600n), false, 'insurer asks more than quoted');
  assert.equal(paymentAllowed(scope, SHOP, req('24000000')), true, 'no expected amount: mandate limits only');
});

test('a facilitator preflight hiccup is retried (no money moved), other refusals are not', async () => {
  const run = async (answers: string[]) => {
    const a = agent({ owner: SHOP, active: true }); let calls = 0;
    (a as unknown as { payAtNow: () => Promise<unknown> }).payAtNow = async () => {
      const why = answers[Math.min(calls++, answers.length - 1)];
      // only a 402 whose decoded x402 error is the exact preflight code comes back retryable (see payAtNow)
      return why === 'ok' ? { ok: true, paymentTx: 'tx' } : { ok: false, reasons: [why], ...(why === 'answered 402: preflight_token_balance_lookup_failed' ? { retryable: true } : {}) };
    };
    const r = await a.buy('/shop/wine/rioja', true);
    return { ok: r.ok, calls };
  };
  assert.deepEqual(await run(['answered 402: preflight_token_balance_lookup_failed', 'ok']), { ok: true, calls: 2 });
  assert.deepEqual(await run(['answered 402: preflight_token_balance_lookup_failed']), { ok: false, calls: 3 }, 'three tries at most');
  assert.deepEqual(await run(['answered 402: insufficient_funds', 'ok']), { ok: false, calls: 1 }, 'a real refusal is not retried');
  assert.deepEqual(await run(['payment failed: socket hang up', 'ok']), { ok: false, calls: 1 }, 'after the request left, never retried: it may have settled');
  assert.deepEqual(await run(['answered 500: preflight_token_balance_lookup_failed in the body', 'ok']), { ok: false, calls: 1 }, 'the code in free text is not enough');
});

test('a failed settlement: its reason is shown, and only a never-broadcast one is retried', async () => {
  const encodePaymentResponseHeader = (s: never) => Buffer.from(JSON.stringify(s)).toString('base64');
  const run = async (settle: object) => {
    const a = agent({ owner: SHOP, active: true }); let calls = 0;
    // the x402 middleware answers a failed settlement with 402, body {}, and the reason in PAYMENT-RESPONSE
    (a as unknown as { payFetch: () => Promise<Response> }).payFetch = async () => { calls++; return new Response('{}', { status: 402, headers: { 'payment-response': encodePaymentResponseHeader(settle as never) } }); };
    const r = await a.buy('/shop/wine/rioja', true) as { ok: boolean; reasons?: string[] };
    return { reasons: r.reasons, calls };
  };
  const base = { success: false, network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', payer: PAYER };
  assert.deepEqual(await run({ ...base, transaction: '', errorReason: 'preflight_token_balance_lookup_failed' }), { reasons: ['answered 402: preflight_token_balance_lookup_failed'], calls: 3 }, 'a failed chain read in verify: retried, reason shown');
  assert.deepEqual(await run({ ...base, transaction: '', errorReason: 'preflight_insufficient_token_funds' }), { reasons: ['answered 402: preflight_insufficient_token_funds'], calls: 1 }, 'a real refusal: shown, not retried');
  assert.equal((await run({ ...base, transaction: '', errorReason: 'some_new_code' })).calls, 1, 'an unknown code is final');
  assert.equal((await run({ ...base, transaction: 'ab'.repeat(32), errorReason: 'preflight_token_balance_lookup_failed' })).calls, 1, 'a transaction attached: never retried');
  assert.equal((await run({ ...base, transaction: '', errorReason: 'submission_failed: RESOURCE_EXHAUSTED' })).calls, 1, 'a submission error may have reached the node: never retried');
});
