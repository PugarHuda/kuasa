/**
 * Kuasa demo shop: a regulated-goods merchant that sells to AI agents over x402.
 *
 * - x402 (exact scheme) priced in EUDemo, an allow-listed euro PLT: only identity-verified EU
 *   accounts can hold or move it, so compliance is enforced by the token itself. An in-process
 *   facilitator (merchant account #1) sponsors the fee, so the agent never needs CCD for gas.
 * - KuasaGuard hooks: before any money moves, the agent's mandate, its owner's ZK proof and the
 *   on-chain registry entry are checked; after settlement a receipt is anchored on-chain.
 * - Also serves the public Kuasa documents (mandates, proofs, agent cards) from .kuasa/public.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as sdk from '@concordium/web-sdk';
import { bazaarResourceServerExtension, declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { x402Facilitator } from '@x402/core/facilitator';
import { paymentMiddleware, setSettlementOverrides, x402ResourceServer } from '@x402/express';
import { CONCORDIUM_TESTNET_CAIP2, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme as FacilitatorScheme } from '@x402/concordium/exact/facilitator';
import { ExactConcordiumScheme as ServerScheme } from '@x402/concordium/exact/server';
import { AuditLog, bigintJson, cis8004GetMetadata, cis8004SetMetadata, claimKey, connect, KuasaCover, KuasaRegistry, paymentOf, registerData, TESTNET, SETTLE_RETRY, wallet, withRetry } from '@kuasa/chain';
import { Cis8004Registry, KuasaGuard, MANDATE_HEADER, type Offer, signCartMandate, signDeliveryNote, type Refunder, SettlementOracle, signSkuNote, UptoFacilitator, uptoServer, verifyPayerProof } from '@kuasa/merchant';

const ROOT = new URL('../../../.kuasa/', import.meta.url);
const PORT = Number(process.env.PORT ?? 4021);
const state = JSON.parse(readFileSync(new URL('state.json', ROOT), 'utf8')) as { registry: string; cover?: string; shopAgent?: string; insurerAgent?: string; market?: { name: string; cover: string; agent?: string }[] };
const merchant = JSON.parse(readFileSync(new URL('accounts/merchant.json', ROOT), 'utf8')).accounts as { credNumber: number; address: string; key: string }[];
const payTo = merchant.find((a) => a.credNumber === 0)!.address;
const sponsor = merchant.find((a) => a.credNumber === 1)!;

/** Payment asset: a PLT token id (6 decimals) or "CCD". */
const ASSET = process.env.KUASA_ASSET ?? 'EUDemo';
const UNIT = 1_000_000n;
const EU = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK'];

/** Catalog: path -> product. Paths are the x402 route patterns, which KuasaGuard keys offers by. */
/** Wine needs Kuasa Cover for the order once the cover contract is deployed. */
const WINE_COVER = state.cover ? { minCover: 20n * UNIT } : {};
const catalog: Record<string, { name: string; price: bigint } & Offer> = {
  '/shop/wine/rioja': { name: 'Rioja Reserva 2019, 75cl', price: 24n * UNIT, category: 'wine', requirements: { minAge: 18, residencyIn: EU, ...WINE_COVER } },
  '/shop/wine/case': { name: 'Case of 6 Rioja Reserva', price: 60n * UNIT, category: 'wine', requirements: { minAge: 18, residencyIn: EU, ...WINE_COVER } },
  '/shop/groceries/bread': { name: 'Sourdough loaf', price: 3n * UNIT, category: 'groceries', requirements: {} },
  '/shop/vape/mint': { name: 'Mint e-liquid 10ml', price: 10n * UNIT, category: 'vape', requirements: { minAge: 18, residencyIn: EU } },
};
/**
 * x402 `upto`: a metered service. The agent signs at most SOMMELIER_MAX; the shop charges 0.1 EUDemo per pairing it
 * returns and its facilitator sends the rest back on-chain in the same settle (packages/merchant/src/upto.ts).
 */
const SOMMELIER = '/shop/sommelier';
const SOMMELIER_MAX = 1n * UNIT;
const PER_PAIRING = UNIT / 10n;
const PAIRINGS = ['Rioja Reserva with lamb', 'Albarino with grilled fish', 'Cava with jamon', 'Garnacha with mushrooms', 'Fino with almonds', 'Verdejo with goat cheese', 'Mencia with roast chicken', 'Priorat with beef stew', 'Txakoli with anchovies', 'Moscatel with almond cake'];

/** Staged warehouse mis-picks for the demo: route -> what actually gets packed. */
const mispick = new Map<string, string>();
const recorderWallet = wallet(sponsor.address, sponsor.key);

const grpc = connect();
/** Signed requests may be addressed to the shop locally or at its public URL (e.g. a tunnel). */
const AUDIENCES = [`http://localhost:${PORT}`, ...(process.env.KUASA_SHOP_PUBLIC_URL ? [process.env.KUASA_SHOP_PUBLIC_URL.replace(/\/$/, '')] : [])];
const registry = new KuasaRegistry(grpc, BigInt(state.registry));
/**
 * Cover from every insurer on the market counts and adds up (co-insurance or a syndicated policy: each
 * insurer pays its own share). One unreadable insurer fails closed.
 */
function marketCover(indexes: string[]) {
  const books = indexes.map((i) => new KuasaCover(grpc, BigInt(i)));
  return {
    coverOf: async (payer: string, order?: string) => {
      const vs = await Promise.all(books.map((b) => b.coverOf(payer, order)));
      return {
        periodRemaining: vs.reduce((a, v) => a + v.periodRemaining, 0n),
        orderLimit: vs.reduce((a, v) => a + v.orderLimit, 0n), // a syndicated order: each insurer's share adds up
        policyId: vs.find((v) => v.policyId !== null)?.policyId ?? null,
      };
    },
  };
}
const guard = new KuasaGuard({
  grpc, network: 'Testnet', registry,
  offers: { ...Object.fromEntries(Object.entries(catalog).map(([p, o]) => [p, { category: o.category, requirements: o.requirements }])), [SOMMELIER]: { category: 'wine', requirements: {} } },
  recorder: wallet(sponsor.address, sponsor.key),
  localOrigin: `http://localhost:${PORT}`, // demo: documents are served by this same process
  agents: new Cis8004Registry(grpc),
  cover: state.cover ? marketCover([state.cover, ...(state.market ?? []).map((m) => m.cover)]) : undefined,
  // the insurer's circuit breaker, read from its CIS-8004 entry
  // every insurer on the market can pause an agent it insures: a hold on any of their entries counts
  holdOf: state.insurerAgent ? async (payer) => {
    let last: string | null = null;
    for (const t of [state.insurerAgent!, ...(state.market ?? []).flatMap((m) => (m.agent ? [m.agent] : []))]) {
      const v = await cis8004GetMetadata(grpc, t, `kuasa:hold:${payer}`);
      if (v?.startsWith('hold')) return v;
      last = v ?? last;
    }
    return last;
  } : undefined,
});

const grpcCfg = { host: TESTNET.grpc.host, port: TESTNET.grpc.port, useTls: true };
const exactFacilitator = new FacilitatorScheme({ signer: withRetry(toConcordiumFacilitatorSigner(sponsor.address, sponsor.key, grpcCfg), SETTLE_RETRY) });
// `upto` refunds are signed by the seller's own account (payTo): the shop delegates them to its facilitator
const payToAcc = merchant.find((a) => a.credNumber === 0)!;
const refund: Refunder = async (to, amount, asset, ref) => {
  const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString(asset));
  const h = await sdk.Token.transfer(token, sdk.AccountAddress.fromBase58(payToAcc.address),
    { recipient: sdk.AccountAddress.fromBase58(to), amount: sdk.TokenAmount.create(amount, 6), memo: sdk.CborMemo.fromString(`kuasa upto refund:${ref}`) },
    sdk.buildBasicAccountSigner(payToAcc.key), undefined, { autoScale: false, validate: true });
  return sdk.TransactionHash.toHexString(h);
};
// v7 settlement oracle: a settle that failed after its payment was broadcast becomes a claim on the payer's cover
// (fileOracle) if the chain shows the payment final. The oracle signs with its own account (KUASA_ORACLE_PROFILE),
// never the shop's or the insurer's; it files only on books that list it.
const ORACLE_QUEUE = new URL('oracle-queue.json', ROOT);
const oracleAcc = (() => { try { return (JSON.parse(readFileSync(new URL(`accounts/${process.env.KUASA_ORACLE_PROFILE ?? 'carol'}.json`, ROOT), 'utf8')).accounts as { credNumber: number; address: string; key: string }[]).find((a) => a.credNumber === 0) ?? null; } catch { return null; } })();
const settlementOracle = new SettlementOracle({
  now: () => Date.now(),
  oracle: oracleAcc?.address ?? '',
  payment: (tx) => paymentOf(grpc, tx, ASSET),
  policyOf: async (payer) => {
    for (const book of [state.cover, ...(state.market ?? []).map((m) => m.cover)].filter((b): b is string => !!b)) {
      const c = new KuasaCover(grpc, BigInt(book));
      if (!oracleAcc || !(await c.isOracle(oracleAcc.address))) continue;
      const v = await c.coverOf(payer);
      if (v.policyId !== null && v.periodRemaining > 0n) return { book, policyId: v.policyId };
    }
    return null;
  },
  file: async (book, p) => { const r = await new KuasaCover(grpc, BigInt(book)).fileOracle(p, wallet(oracleAcc!.address, oracleAcc!.key)); return { hash: r.hash, id: KuasaCover.idFromEvents(r.summary, BigInt(book)) }; },
  publish: (sha, text) => { const dir = new URL('public/oracle/', ROOT); mkdirSync(dir, { recursive: true }); writeFileSync(new URL(`${sha}.json`, dir), text); },
  save: (q) => writeFileSync(ORACLE_QUEUE, JSON.stringify(q.slice(-200), null, 2)),
}, existsSync(ORACLE_QUEUE) ? JSON.parse(readFileSync(ORACLE_QUEUE, 'utf8')) : []);
const settleExact = exactFacilitator.settle.bind(exactFacilitator);
exactFacilitator.settle = (async (p: never, r: { payTo: string; amount: string; asset: string }, c?: never) => {
  const out = await settleExact(p, r as never);
  settlementOracle.onSettle(out as never, { payTo: r.payTo, amount: (p as { accepted?: { amount?: string } }).accepted?.amount ?? r.amount, asset: ASSET });
  return out;
}) as typeof exactFacilitator.settle;
if (oracleAcc) setInterval(() => { void settlementOracle.sweep().catch((e) => console.error('[oracle]', (e as Error).message)); }, 30_000);
const facilitator = new x402Facilitator().register(CONCORDIUM_TESTNET_CAIP2, exactFacilitator)
  .register(CONCORDIUM_TESTNET_CAIP2, new UptoFacilitator(exactFacilitator as never, refund, new Set([payTo])) as never);
const server = new x402ResourceServer(facilitator as never).register(CONCORDIUM_TESTNET_CAIP2, new ServerScheme())
  .register(CONCORDIUM_TESTNET_CAIP2, uptoServer(new ServerScheme()) as never).registerExtension(bazaarResourceServerExtension);
// Receipts survive restarts (buyers look them up to file claims).
const RECEIPTS = new URL('shop-receipts.json', ROOT);
if (existsSync(RECEIPTS)) guard.receipts.push(...JSON.parse(readFileSync(RECEIPTS, 'utf8')));
const saveReceipts = () => { const tmp = new URL('shop-receipts.json.tmp', ROOT); writeFileSync(tmp, JSON.stringify(guard.receipts)); renameSync(tmp, RECEIPTS); };
// EU AI Act Art. 12: every guard decision is logged; batches are anchored on-chain every minute.
const audit = new AuditLog({ dir: new URL('audit/shop/', ROOT), register: (d) => registerData(grpc, d, wallet(sponsor.address, sponsor.key)) })
  .start(60_000, (e) => console.error('[audit]', e.message));
server.onBeforeVerify((async (ctx: Parameters<typeof guard.beforeVerify>[0]) => {
  const r = await guard.beforeVerify(ctx);
  const payer = (ctx.paymentPayload.payload as { signedTransaction?: { header?: { sender?: string } } })?.signedTransaction?.header?.sender;
  audit.append({ kind: 'guard-decision', payer, payTo: ctx.requirements.payTo, amount: ctx.requirements.amount, outcome: r ? 'refused' : 'allowed', reason: r?.message });
  return r;
}) as never)
  .onAfterSettle((async (ctx: Parameters<typeof guard.afterSettle>[0]) => {
    await guard.afterSettle(ctx);
    // Fulfilment scan: what was actually packed for this order (a staged mis-pick ships something else).
    const r = guard.receipts.find((x) => x.paymentTx === ctx.result.transaction);
    const wrong = r?.route ? mispick.get(r.route) : undefined;
    if (r && wrong) { r.shipped = wrong; mispick.delete(r.route!); }
    saveReceipts(); audit.append({ kind: 'settled', paymentTx: ctx.result.transaction, amount: ctx.requirements.amount }); }) as never)
  .onSettleFailure(guard.settleFailed as never)
  .onAfterVerify(guard.afterVerify as never)
  .onVerifyFailure(guard.verifyFailed as never)
  .onVerifiedPaymentCanceled(guard.verifiedCanceled as never);

const routes: Record<string, unknown> = Object.fromEntries(Object.entries(catalog).map(([path, p]) => [`GET ${path}`, {
  accepts: { scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, payTo, price: { amount: String(p.price), asset: ASSET }, maxTimeoutSeconds: 120 },
  description: p.name, mimeType: 'application/json', serviceName: 'Kuasa demo shop', tags: ['kuasa', p.category],
  // x402 Bazaar discovery: agents can find this resource and how to call it
  extensions: declareDiscoveryExtension({ input: {}, output: { example: { ok: true, item: p.name, shipped: 'order confirmed' } } }),
}]));

routes[`GET ${SOMMELIER}`] = {
  accepts: { scheme: 'upto', network: CONCORDIUM_TESTNET_CAIP2, payTo, price: { amount: String(SOMMELIER_MAX), asset: ASSET }, maxTimeoutSeconds: 120 },
  description: 'Wine pairings, 0.1 EUDemo each (pay for what you get, up to 1 EUDemo)', mimeType: 'application/json', serviceName: 'Kuasa demo shop', tags: ['kuasa', 'service', 'upto'],
  extensions: declareDiscoveryExtension({ input: { n: 3 }, output: { example: { ok: true, pairings: ['Rioja Reserva with lamb'], charged: '100000' } } }),
} as never;

const app = express();
const json = (res: express.Response, body: unknown, status = 200) => res.status(status).type('json').send(JSON.stringify(body, bigintJson));

app.use((_, res, next) => { res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', '*'); res.setHeader('access-control-expose-headers', '*'); next(); });
app.use('/kuasa', express.static(fileURLToPath(new URL('public/', ROOT))));

/** A2A Agent Card with the Kuasa extension: buying agents check this token in CIS-8004 before paying. */
app.get('/.well-known/agent-card.json', (_, res) => json(res, {
  name: 'Kuasa demo shop', description: 'Regulated goods for AI agents (age and residency checked with ZK proofs; insured purchases).',
  url: `http://localhost:${PORT}`, protocols: ['x402', 'kuasa/v1'],
  kuasa: { payTo, agentToken: state.shopAgent, agentRegistry: '<12802,0>', asset: ASSET, cover: state.cover ? `<${state.cover},0>` : undefined },
}));

/** x402 discovery listing (Bazaar shape) of every paid resource, with the Kuasa requirements an agent must meet. */
app.get('/discovery/resources', (_req, res) => json(res, { x402Version: 2, items: Object.entries(catalog).map(([path, p]) => ({ resource: `http://localhost:${PORT}${path}`, type: 'http', method: 'GET', accepts: [{ scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, payTo, amount: String(p.price), asset: ASSET }], metadata: { description: p.name, category: p.category, kuasa: { requirements: p.requirements, mandateHeader: MANDATE_HEADER } } })) }));

app.get('/catalog', (_, res) => json(res, [...Object.entries(catalog).map(([path, p]) => ({ path, name: p.name, price: p.price, asset: ASSET, category: p.category, requirements: p.requirements })),
  { path: SOMMELIER, name: 'Wine pairings (metered)', price: PER_PAIRING, unit: 'pairing', scheme: 'upto', maxPerCall: SOMMELIER_MAX, asset: ASSET, category: 'wine', requirements: {} }]));

/** Free pre-flight: would this agent be allowed to buy `path`? Same decision as the paid route. */
app.get('/quote', async (req, res) => {
  const path = String(req.query.path ?? '');
  const p = catalog[path];
  if (!p) return json(res, { ok: false, reasons: ['unknown product'] }, 404);
  const payer = String(req.query.payer ?? '');
  const d = await guard.decide({ mandateUrl: req.header(MANDATE_HEADER), route: path, payer, payTo, asset: ASSET, amount: p.price });
  // An order reference lets the agent buy per-order cover before paying (send it back in x-kuasa-order).
  // Only for a requester who proves control of the payer (mandate URLs are public).
  let orderRef: string | undefined;
  let orderRefNote: string | undefined;
  if (d.ok || d.reasons.every((r) => r.startsWith('cover required'))) {
    const proven = await verifyPayerProof({ header: (n) => req.header(n), payer, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) });
    if (!proven) orderRefNote = 'payer proof required for an order reference';
    else orderRef = await guard.issueOrderRef({ payer, payTo, route: path, amount: p.price }).catch((e) => { orderRefNote = (e as Error).message; return undefined; });
  }
  json(res, { ...d, orderRef, orderRefNote, amount: p.price, payTo });
});

// Operator view for the console: loopback only.
/** Lets a buyer find the on-chain receipt for its own payment (both are public on-chain). */
app.get('/receipt/:paymentTx', (req, res) => {
  const r = guard.receipts.find((x) => x.paymentTx === req.params.paymentTx);
  return r ? json(res, { order: r.order, orderRef: r.orderRef, receiptTx: r.receiptTx, amount: r.amount }) : json(res, { pending: true }, 404);
});

/** The agent's own purchase history (needs its payer proof: what was bought is not on-chain). */
app.get('/payments/:payer', async (req, res) => {
  const payer = req.params.payer;
  const ok = await verifyPayerProof({ header: (n) => req.header(n), payer, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }).catch(() => false);
  if (!ok) return json(res, { error: 'payer proof required' }, 401);
  json(res, guard.receipts.filter((r) => r.payer === payer).slice(-20).map(({ route, amount, paymentTx, at }) => ({ item: route, amount, paymentTx, at: at && new Date(at).toISOString() })));
});

/**
 * Signed delivery note for one of the buyer's orders: ordered vs. shipped item, signed by the account
 * that recorded the receipt on-chain. It is the evidence for a wrong-item or outside-intent claim.
 */
app.get('/delivery/:paymentTx', async (req, res) => {
  const r = guard.receipts.find((x) => x.paymentTx === req.params.paymentTx);
  if (!r?.payer || !r.route) return json(res, { error: 'unknown order' }, 404);
  const ok = await verifyPayerProof({ header: (n) => req.header(n), payer: r.payer, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }).catch(() => false);
  if (!ok) return json(res, { error: 'payer proof required' }, 401);
  const note = { v: 1 as const, order: r.order, paymentTx: r.paymentTx, ordered: r.route, shipped: r.shipped ?? r.route, at: r.at ?? 0 };
  json(res, await signDeliveryNote(note, sponsor.address, recorderWallet.signer));
});

/**
 * kuasa-cover v8: the same order as two Ed25519 notes the cover contract checks itself (`fileWrongItem`): the sku the
 * shop agreed to ship and the sku it shipped, signed with the recorder's key the insurer listed. Anyone can file them.
 */
app.get('/delivery/:paymentTx/v8', async (req, res) => {
  const r = guard.receipts.find((x) => x.paymentTx === req.params.paymentTx);
  if (!r?.payer || !r.route || !r.order) return json(res, { error: 'unknown order' }, 404);
  const ok = await verifyPayerProof({ header: (n) => req.header(n), payer: r.payer, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }).catch(() => false);
  if (!ok) return json(res, { error: 'payer proof required' }, 401);
  json(res, { order: r.order, ordered: r.route, shipped: r.shipped ?? r.route, cart: signSkuNote('kuasa-cart:v1', r.order, r.route, sponsor.key), delivery: signSkuNote('kuasa-delivery:v1', r.order, r.shipped ?? r.route, sponsor.key) });
});

/** The AP2 Cart Mandate for one order, signed by the account that records receipts: what the shop agreed to ship. */
app.get('/cart/:paymentTx', async (req, res) => {
  const r = guard.receipts.find((x) => x.paymentTx === req.params.paymentTx);
  if (!r?.payer || !r.route || !r.order) return json(res, { error: 'unknown order' }, 404);
  const ok = await verifyPayerProof({ header: (n) => req.header(n), payer: r.payer, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }).catch(() => false);
  if (!ok) return json(res, { error: 'payer proof required' }, 401);
  const line = { label: r.route, amount: { currency: 'EUR', value: Number(catalog[r.route]?.price ?? 0) / 1e6 } };
  const contents = { id: r.order, user_cart_confirmation_required: false, cart_expiry: new Date((r.at ?? Date.now()) + 15 * 60_000).toISOString(), merchant_name: 'Kuasa demo shop', payment_request: { method_data: [{ supported_methods: 'x402-concordium', data: { asset: ASSET } }], details: { id: r.order, display_items: [line], total: { label: 'total', amount: line.amount } } } };
  json(res, await signCartMandate(contents, sponsor.address, recorderWallet.signer));
});

/**
 * Resolution before dispute (Visa RDR style), opt-in: KUASA_SHOP_RDR_MAX (EUR) > 0 makes this shop refund a
 * duplicate an insurer detected, up to that amount, before any claim is filed. The shop checks the pair itself
 * from its own receipts (same payer, same item, both paid here), so the request needs no trust. Off by default:
 * the demo's duplicate becomes a claim so the insurance path is what visitors see.
 */
const RDR_MAX = BigInt(Math.round(Number(process.env.KUASA_SHOP_RDR_MAX ?? 0) * 1e6));
const RDR_FILE = new URL('shop-rdr.json', ROOT);
const rdrDone = new Set<string>(existsSync(RDR_FILE) ? JSON.parse(readFileSync(RDR_FILE, 'utf8')) : []);
app.post('/rdr', express.json(), async (req, res) => {
  const txs = Array.isArray(req.body?.paymentTxs) ? (req.body.paymentTxs as unknown[]).map(String) : [];
  if (!RDR_MAX) return json(res, { refund: null, reason: 'this shop does not refund before a dispute' });
  if (!loopback(req)) return json(res, { refund: null, reason: 'insurers on this host only' }, 403); // ponytail: a signed insurer request when insurers live elsewhere
  const [a, b] = txs.map((t) => guard.receipts.find((x) => x.paymentTx === t));
  if (txs.length !== 2 || !a || !b || a === b || a.payer !== b.payer || a.route !== b.route || !a.payer) return json(res, { refund: null, reason: 'not a duplicate pair of this shop' }, 400);
  const price = catalog[a.route!]?.price ?? 0n;
  if (price <= 0n || price > RDR_MAX) return json(res, { refund: null, reason: "above this shop's refund-first limit" });
  if (Math.abs((a.at ?? 0) - (b.at ?? 0)) > 10 * 60_000) return json(res, { refund: null, reason: 'not within the 10-minute duplicate window' }, 400);
  // every payment counts once: no pair that reuses a payment already refunded against
  if (rdrDone.has(a.paymentTx) || rdrDone.has(b.paymentTx)) return json(res, { refund: null, reason: 'already refunded' });
  rdrDone.add(a.paymentTx); rdrDone.add(b.paymentTx); // before the transfer: a retry never pays twice
  writeFileSync(RDR_FILE, JSON.stringify([...rdrDone]));
  const payKey = merchant.find((x) => x.credNumber === 0)!.key;
  const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString(ASSET));
  const h = await sdk.Token.transfer(token, sdk.AccountAddress.fromBase58(payTo), { recipient: sdk.AccountAddress.fromBase58(a.payer), amount: sdk.TokenAmount.create(price, 6), memo: sdk.CborMemo.fromString(`kuasa refund:${b.order}`) }, sdk.buildBasicAccountSigner(payKey), undefined, { autoScale: false, validate: true });
  json(res, { refund: sdk.TransactionHash.toHexString(h) });
});

// behind a reverse proxy every request comes from loopback: the Host header must be local too (a proxy forwards the public one)
const loopback = (req: express.Request) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && [`localhost:${PORT}`, `127.0.0.1:${PORT}`].includes(req.get('host') ?? '');
/** Demo only (loopback): the warehouse mis-picks the next order of `route` and ships `ship` instead. */
app.post('/demo/mispick', express.json(), (req, res) => {
  const { route, ship } = req.body ?? {};
  if (!loopback(req)) return json(res, { error: 'forbidden' }, 403);
  if (!catalog[route] || !catalog[ship] || route === ship) return json(res, { error: 'route and ship must be two different catalog paths' }, 400);
  mispick.set(route, ship);
  json(res, { staged: { route, ship } });
});

app.get('/kuasa-log', (req, res) => !loopback(req) ? json(res, { error: 'forbidden' }, 403) : json(res, { log: guard.log.slice(-50), receipts: guard.receipts, audit: audit.anchors(), unrecorded: guard.unrecorded, registry: `<${state.registry},0>`, payTo, sponsor: sponsor.address }));

app.use(paymentMiddleware(routes as never, server));
for (const [path, p] of Object.entries(catalog)) {
  app.get(path, (_, res) => json(res, { ok: true, item: p.name, price: p.price, asset: ASSET, shipped: 'order confirmed; ships to the address on file' }));
}
app.get(SOMMELIER, (req, res) => {
  const n = Math.max(1, Math.min(PAIRINGS.length, Number(req.query.n) || 1));
  const charged = PER_PAIRING * BigInt(n);
  setSettlementOverrides(res, { amount: String(charged) }); // x402 settles this; the rest of the maximum goes back
  json(res, { ok: true, pairings: PAIRINGS.slice(0, n), charged, max: SOMMELIER_MAX, asset: ASSET });
});

/**
 * Counterparty attestation for every new Kuasa Cover claim: is each claimed order in our sales book,
 * sold under the mandate of the policy being claimed on? Published as kuasa:attest:<id> on the shop's
 * own CIS-8004 entry (owner account). scripts/merchant-attest.ts backfills older claims.
 */
const owner = merchant.find((a) => a.credNumber === 0)!;
let attestFrom = 0n;
async function attestNewClaims() {
  if (!state.cover || !state.shopAgent) return;
  const cover = new KuasaCover(grpc, BigInt(state.cover));
  for (let id = attestFrom; ; id++) {
    const c = await cover.claim(id);
    if (!c) { attestFrom = id; return; }
    const key = claimKey('attest', state.cover, id);
    if (await cis8004GetMetadata(grpc, state.shopAgent, key)) continue;
    const mandateId = (await cover.policy(c.policyId))?.mandate.id;
    const found = c.orders.filter((o) => guard.receipts.some((r) => r.order === o && r.mandate === mandateId)).length;
    const verdict = new Set(c.orders).size < c.orders.length ? 'orders-duplicate' : found === c.orders.length ? 'orders-match' : found === 0 ? 'orders-unknown' : 'orders-partial';
    const value = `${verdict};orders=${found}/${c.orders.length};src=sales-book;by=merchant;at=${Math.floor(Date.now() / 1000)}`;
    await cis8004SetMetadata(grpc, state.shopAgent, key, value, wallet(owner.address, owner.key));
    audit.append({ kind: 'claim-attested', claimId: String(id), verdict });
  }
}
setInterval(() => { void attestNewClaims().catch((e) => console.error('[shop] attestation failed', (e as Error).message)); }, 60_000);

app.listen(PORT, process.env.HOST ?? '127.0.0.1', () => console.log(`[shop] http://localhost:${PORT}  registry <${state.registry},0>  payTo ${payTo}`));
