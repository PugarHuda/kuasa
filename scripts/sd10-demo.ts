/**
 * Agent-to-agent service cover (SD10), live through the hosted insured x402 facilitator:
 * a seller agent (the shop's account) sells two API calls over x402; Bob's agent pays both. The hosted
 * facilitator settles each payment, signs a cover record and collects the premium on-chain from the seller.
 * The seller confirms one delivery; the other is never confirmed, so after the 10-minute window Bob's agent
 * claims it with its signed cover record and is paid back from Kuasa Cover's pool.
 *   tsx sd10-demo.ts            (the wait is real: about 11 minutes)
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { coverOf, makePayerProof, verifyCoverRecord } from '@kuasa/merchant';
import { acct } from './lib/mandate.js';

const FAC = (process.env.KUASA_FACILITATOR ?? 'https://kuasa-live.onrender.com/facilitator').replace(/\/$/, '');
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const seller = acct('merchant', 0), buyer = acct('bob', 1);
const PRICE = '200000'; // 0.2 EUDemo per call

// @x402/* are dependencies of the shop and the agent: resolve them from there
const fromShop = createRequire(new URL('../packages/shop/package.json', import.meta.url));
const fromAgent = createRequire(new URL('../packages/agent/package.json', import.meta.url));
const load = (r: NodeRequire, m: string) => import(pathToFileURL(r.resolve(m)).href);
const { HTTPFacilitatorClient, x402ResourceServer } = await load(fromShop, '@x402/core/server');
const { paymentMiddleware } = await load(fromShop, '@x402/express');
const { CONCORDIUM_TESTNET_CAIP2 } = await load(fromShop, '@x402/concordium');
const { ExactConcordiumScheme: ServerScheme } = await load(fromShop, '@x402/concordium/exact/server');
const { ExactConcordiumScheme: ClientScheme } = await load(fromAgent, '@x402/concordium/exact/client');
const { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } = await load(fromAgent, '@x402/fetch');
const express = (await load(fromShop, 'express')).default;

const post = async (path: string, body: unknown, who = seller) => {
  const r = await fetch(`${FAC}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(await makePayerProof(who.address.address, who.signer, FAC)) }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
};

console.log('1. the seller agent opts in to SD10 at the hosted facilitator (signed with its account key)');
console.log('  ', JSON.stringify((await post('/services', {})).body));
const coverKey = (await (await fetch(`${FAC}/cover-key`)).json() as { publicKey: string }).publicKey;

// the seller's API: two paid calls, both marked as an agent service
// the seller signs its settle calls (payer proof for its payTo account): only then does the facilitator add SD10
const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: FAC, createAuthHeaders: async () => ({ settle: await makePayerProof(seller.address.address, seller.signer, FAC) }) })).register(CONCORDIUM_TESTNET_CAIP2, new ServerScheme());
const accepts = { scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, payTo: seller.address.address, price: { amount: PRICE, asset: 'EUDemo' }, maxTimeoutSeconds: 120, extra: { kuasaService: true } };
const app = express();
app.use(paymentMiddleware({ 'GET /translate': { accepts, description: 'translate a product page', mimeType: 'application/json' }, 'GET /forecast': { accepts, description: 'demand forecast', mimeType: 'application/json' } }, server));
app.get('/translate', (_q, res) => res.json({ ok: true, text: 'Rioja Reserva 2019, 75 cl' }));
app.get('/forecast', (_q, res) => res.json({ ok: true, queued: 'the forecast job will run later' })); // paid, never delivered
const http = app.listen(4041);

// the buyer pays only this seller, only this price (x402's USD spend caps do not know EUDemo)
const pay = wrapFetchWithPayment(fetch, new x402Client().register(CONCORDIUM_TESTNET_CAIP2, new ClientScheme({ accountAddress: buyer.address, signer: buyer.signer })).setSpendControls(false).registerPolicy((_: unknown, reqs: { payTo: string; amount: string }[]) => reqs.filter((r) => r.payTo === seller.address.address && r.amount === PRICE)));
const buy = async (path: string) => {
  const r = await pay(`http://localhost:4041${path}`);
  const settle = decodePaymentResponseHeader(r.headers.get('PAYMENT-RESPONSE')!);
  const cover = coverOf(settle);
  if (!cover?.record) throw new Error(`${path}: no cover in the settle response (HTTP ${r.status}): ${JSON.stringify(settle)}`);
  console.log(`   ${path}: paid ${link(settle.transaction)}; cover ${cover.record.coverId.slice(0, 12)}… (${cover.record.terms.covers.at(-1)}), signature valid: ${verifyCoverRecord(cover, coverKey)}, premium ${Number(cover.record.premium) / 1e6} EUDemo paid by the seller`);
  return cover;
};
console.log("2. Bob's agent pays for two calls over x402 (the hosted facilitator settles each and signs its cover)");
const delivered = await buy('/translate');
const missing = await buy('/forecast');
http.close();

console.log('3. the seller confirms the translation was delivered; it never confirms the forecast');
console.log('  ', JSON.stringify((await post('/delivered', { coverId: delivered.record.coverId })).body));
await new Promise((r) => setTimeout(r, 30_000));
const ledger = await (await fetch(`${FAC}/ledger`)).json() as { collected: { coverId: string; tx: string }[] };
for (const c of [delivered, missing]) { const tx = ledger.collected.find((x) => x.coverId === c.record.coverId)?.tx; console.log(`   premium for ${c.record.coverId.slice(0, 12)}… collected on-chain, seller to pool: ${tx ? link(tx) : 'not yet'}`); }

console.log('4. Bob\'s agent claims too early, then after the 10-minute delivery window');
console.log('   early:', JSON.stringify((await post('/claim', { cover: missing }, buyer)).body));
await new Promise((r) => setTimeout(r, 10.5 * 60_000));
console.log('   delivered call:', JSON.stringify((await post('/claim', { cover: delivered }, buyer)).body));
const paid = await post('/claim', { cover: missing }, buyer);
const payoutTx = (paid.body.claim as { payoutTx?: string } | undefined)?.payoutTx;
console.log('   undelivered call:', JSON.stringify(paid.body), payoutTx ? `\n   paid back from Kuasa Cover's pool: ${link(payoutTx)}` : '');
process.exit(0);
