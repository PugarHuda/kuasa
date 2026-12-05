/**
 * SD10 for a seller whose key the hosted facilitator does not hold (the investor persona's account): it prepays
 * premiums with an EUDemo deposit into Kuasa Cover's pool (memo "kuasa sd10 deposit"), registered at
 * POST /facilitator/deposit. Bob's agent buys one call that is never delivered; its premium comes out of the
 * deposit and the call's price is escrowed from it; after the 10-minute window Bob's agent is paid back out of that
 * escrow (a seller cannot drain the providers' capital by buying its own call and never delivering it).
 *   tsx sd10-deposit-demo.ts       (about 11 minutes)
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as sdk from '@concordium/web-sdk';
import { connect } from '@kuasa/chain';
import { coverOf, makePayerProof } from '@kuasa/merchant';
import { acct } from './lib/mandate.js';
import { loadProfile } from './lib/identity.js';

const FAC = (process.env.KUASA_FACILITATOR ?? 'https://kuasa-live.onrender.com/facilitator').replace(/\/$/, '');
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const seller = acct('investor', 0), buyer = acct('bob', 1);
const PRICE = '200000', DEPOSIT = 500_000n; // the deposit covers the premium and escrows the call price (SD10)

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

console.log('1. a seller whose key the facilitator does not hold opts in to SD10 and prepays premiums');
console.log('  ', JSON.stringify((await post('/services', {})).body));
const pool = (loadProfile('insurer').accounts.find((a) => a.credNumber === 0)!).address; // Kuasa Cover's pool (the facilitator's pool)
const credit = BigInt((await (await fetch(`${FAC}/ledger`)).json() as { deposits?: Record<string, string> }).deposits?.[seller.address.address] ?? 0);
if (credit >= BigInt(PRICE) * 2n) console.log(`   deposit already credited: ${Number(credit) / 1e6} EUDemo`);
else {
const grpc = connect();
const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
const h = sdk.TransactionHash.toHexString(await sdk.Token.transfer(token, seller.address, { recipient: sdk.AccountAddress.fromBase58(pool), amount: sdk.TokenAmount.create(DEPOSIT, 6), memo: sdk.CborMemo.fromString('kuasa sd10 deposit') }, seller.signer, undefined, { autoScale: false, validate: true }));
await grpc.waitForTransactionFinalization(sdk.TransactionHash.fromHexString(h));
console.log(`   deposit ${Number(DEPOSIT) / 1e6} EUDemo into the pool ${pool}: ${link(h)}`);
console.log('   registered:', JSON.stringify((await post('/deposit', { tx: h })).body));
}

const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: FAC, createAuthHeaders: async () => ({ settle: await makePayerProof(seller.address.address, seller.signer, FAC) }) })).register(CONCORDIUM_TESTNET_CAIP2, new ServerScheme());
const accepts = { scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, payTo: seller.address.address, price: { amount: PRICE, asset: 'EUDemo' }, maxTimeoutSeconds: 120, extra: { kuasaService: true } };
const app = express();
app.use(paymentMiddleware({ 'GET /report': { accepts, description: 'a market report', mimeType: 'application/json' } }, server));
app.get('/report', (_q, res) => res.json({ ok: true, queued: 'the report will be sent later' })); // paid, never delivered
const http = app.listen(4042);
const pay = wrapFetchWithPayment(fetch, new x402Client().register(CONCORDIUM_TESTNET_CAIP2, new ClientScheme({ accountAddress: buyer.address, signer: buyer.signer })).setSpendControls(false).registerPolicy((_: unknown, reqs: { payTo: string; amount: string }[]) => reqs.filter((r) => r.payTo === seller.address.address && r.amount === PRICE)));

console.log("2. Bob's agent pays for a report over x402");
const r = await pay('http://localhost:4042/report');
if (!r.headers.get('PAYMENT-RESPONSE')) throw new Error(`not paid (HTTP ${r.status}): ${await r.text()} ${r.headers.get('PAYMENT-REQUIRED') ? Buffer.from(r.headers.get('PAYMENT-REQUIRED')!, 'base64').toString() : ''}`);
const settle = decodePaymentResponseHeader(r.headers.get('PAYMENT-RESPONSE')!);
const cover = coverOf(settle);
http.close();
if (!cover?.record) throw new Error(`no cover: ${JSON.stringify(settle)}`);
console.log(`   paid ${link(settle.transaction)}; cover ${cover.record.coverId.slice(0, 12)}… (${cover.record.terms.covers.at(-1)}), premium ${Number(cover.record.premium) / 1e6} EUDemo`);
const ledger = await (await fetch(`${FAC}/ledger`)).json() as { deposits: Record<string, string>; collected: { coverId: string; tx: string }[] };
console.log(`   premium and the call's price (escrow) taken from the deposit (${ledger.collected.find((c) => c.coverId === cover.record.coverId)?.tx ?? 'not yet'}); deposit left ${Number(ledger.deposits[seller.address.address] ?? 0) / 1e6} EUDemo`);

console.log('3. the report never arrives; after the 10-minute delivery window Bob\'s agent claims');
await new Promise((res) => setTimeout(res, 10.5 * 60_000));
const paid = await post('/claim', { cover }, buyer);
const payoutTx = (paid.body.claim as { payoutTx?: string } | undefined)?.payoutTx;
console.log('  ', JSON.stringify(paid.body), payoutTx ? `\n   paid back out of the seller's escrow, held in Kuasa Cover's pool (not the providers' capital): ${link(payoutTx)}` : '');
process.exit(0);
