/**
 * Insured x402 facilitator (prototype). A seller points its x402 resource server here instead of at a plain
 * facilitator. /verify and /settle are the real @x402/concordium exact facilitator (the shop's, same sponsor
 * account); on every successful settle it also prices per-payment cover (the hosted GET /price model, neutral
 * inputs), books the premium against the merchant in .kuasa/insured-facilitator-ledger.json (bookkeeping only,
 * no funds move) and returns an Ed25519-signed cover record in settle.extensions['kuasa-cover'].
 *
 *   GET  /supported   x402 supported kinds (+ the cover key in extra)
 *   POST /verify      { x402Version, paymentPayload, paymentRequirements } -> VerifyResponse
 *   POST /settle      same body -> SettleResponse (+ extensions['kuasa-cover']); SD10 only when the seller signs the call
 *                     (x-kuasa-payer* payer proof for payTo; @x402/core HTTPFacilitatorClient createAuthHeaders)
 * ponytail: payer proofs are not bound to the action, only to this origin and a 5-minute window; they travel only to
 * this server over TLS, and a replay can do no more than the seller itself just did
 *   GET  /cover-key   the Ed25519 public key insurers check cover records against
 *   GET  /ledger      premiums booked per merchant
 *   GET  /discovery/resources  x402 Bazaar-style list of the resources settled here, each marked insured (and SD10 when it is)
 *   POST /services    {} with the seller's payer proof: its payments marked extra.kuasaService get SD10 (opt-in by the
 *                     seller itself, so nobody can put SD10 on someone else's payTo)
 *   POST /delivered   { coverId } with the seller's payer proof (x-kuasa-payer* as the payTo account): service delivered
 *   POST /claim       { cover } + the buyer's payer proof: SD10 (only on covers whose seller set extra.kuasaService) (agent-to-agent service cover) is owed when the
 *                     seller did not confirm delivery within SERVICE_DELIVERY_MS; booked, no funds move
 *
 * Run: pnpm --filter @kuasa/scripts exec tsx insured-facilitator.ts   (PORT, default 4030)
 */
import { createServer } from 'node:http';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as sdk from '@concordium/web-sdk';
import { connect, TESTNET } from '@kuasa/chain';
import { quote as coverQuote } from '@kuasa/cover';
import { attachCover, COVER_EXTENSION, coverRecord, publicKeyHex, SERVICE_DELIVERY_MS, SERVICE_TERM, signCoverRecord, type SignedCoverRecord, UptoFacilitator, verifyCoverRecord, verifyPayerProof } from '@kuasa/merchant';

const ROOT = new URL('../.kuasa/', import.meta.url);
const PORT = Number(process.env.PORT ?? 4030);
const INSURER = process.env.KUASA_INSURER ?? 'Kuasa Cover';
// the origins a seller's payer proof may name: this server and the hosted proxy in front of it
const AUDIENCE = [`http://localhost:${PORT}`, `${(process.env.KUASA_PUBLIC_ORIGIN ?? 'https://kuasa-live.onrender.com').replace(/\/$/, '')}/facilitator`];

// ponytail: @x402/* is a dependency of the shop, not of scripts; resolve it from there instead of adding deps.
const fromShop = createRequire(new URL('../packages/shop/package.json', import.meta.url));
const load = (m: string) => import(pathToFileURL(fromShop.resolve(m)).href);
const { x402Facilitator } = await load('@x402/core/facilitator');
const { CONCORDIUM_TESTNET_CAIP2, toConcordiumFacilitatorSigner } = await load('@x402/concordium');
const { ExactConcordiumScheme } = await load('@x402/concordium/exact/facilitator');

// Same sponsor account as the shop's in-process facilitator (merchant credential #1): it pays the fee to submit.
const sponsor = (JSON.parse(readFileSync(new URL('accounts/merchant.json', ROOT), 'utf8')).accounts as { credNumber: number; address: string; key: string }[]).find((a) => a.credNumber === 1)!;
const exactScheme = new ExactConcordiumScheme({
  signer: toConcordiumFacilitatorSigner(sponsor.address, sponsor.key, { host: TESTNET.grpc.host, port: TESTNET.grpc.port, useTls: true }),
});
// x402 `upto` for the sellers whose keys this host holds (the refund is signed by the seller): the cover on such a
// payment is priced on what the seller charged, not on the maximum the buyer signed (metered cover)
const UPTO_REFUNDS = new URL('insured-facilitator-upto-refunds.json', ROOT);
const uptoRefunded = new Set<string>(existsSync(UPTO_REFUNDS) ? JSON.parse(readFileSync(UPTO_REFUNDS, 'utf8')) : []);
const uptoSellers = new Map((JSON.parse(readFileSync(new URL('accounts/merchant.json', ROOT), 'utf8')).accounts as { address: string; key: string }[]).map((a) => [a.address, a.key]));
const facilitator = new x402Facilitator().register(CONCORDIUM_TESTNET_CAIP2, exactScheme)
  .register(CONCORDIUM_TESTNET_CAIP2, new UptoFacilitator(exactScheme, async (to, amount, asset, ref, seller) => {
    // one refund per settled payment, ever (kept before sending)
    if (uptoRefunded.has(ref)) throw new Error('already refunded');
    uptoRefunded.add(ref); writeFileSync(UPTO_REFUNDS, JSON.stringify([...uptoRefunded]));
    return transfer(seller, uptoSellers.get(seller)!, to, asset, amount, `kuasa upto refund:${ref}`);
  }, new Set(uptoSellers.keys())));

// Cover signing key: created once, kept under .kuasa/ (gitignored).
const KEY = new URL('insured-facilitator-key.pem', ROOT);
if (!existsSync(KEY)) writeFileSync(KEY, generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
const coverKey = createPrivateKey(readFileSync(KEY));
const coverPub = publicKeyHex(coverKey);

type Booked = { coverId: string; merchant: string; premium: string; asset: string; transaction: string; at: number; /** the premium transfer, merchant to pool (set before sending: never twice) */ premiumTx?: string; deliveredAt?: number; claim?: { amount: string; at: number; reason: 'SD10'; /** paid from Kuasa Cover's pool when the premium was collected on-chain */ payoutTx?: string; /** paid out of the seller's escrow (already in the pool), not the providers' capital */ fromEscrow?: boolean };
  /** SD10 cover for a deposit seller: the call's price, escrowed from its deposit until it confirms delivery */ held?: string; service?: boolean; amount?: string; /** the cover's end (escrow goes back to the seller after it, if never claimed) */ until?: number };
const LEDGER = new URL('insured-facilitator-ledger.json', ROOT);
const ledger: Booked[] = existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : [];
const book = (c: SignedCoverRecord) => {
  if (ledger.some((b) => b.coverId === c.record.coverId)) return; // retried /settle: already charged
  const r = c.record;
  ledger.push({ coverId: r.coverId, merchant: r.merchant, premium: r.premium, asset: r.asset, transaction: r.transaction, at: r.issuedAt, service: r.terms.covers.includes(SERVICE_TERM), amount: r.amount, until: r.terms.validUntil });
  saveLedger();
};
const saveLedger = () => {
  const tmp = new URL('insured-facilitator-ledger.json.tmp', ROOT);
  writeFileSync(tmp, JSON.stringify(ledger, null, 1));
  renameSync(tmp, LEDGER);
};
// The premium is collected on-chain, merchant to Kuasa Cover's pool, when this host holds the merchant's key
// (the hosted shop's accounts); for any other merchant it stays booked as owed.
const merchantKeys = new Map((JSON.parse(readFileSync(new URL('accounts/merchant.json', ROOT), 'utf8')).accounts as { address: string; key: string }[]).map((a) => [a.address, a.key]));
const poolAcc = (JSON.parse(readFileSync(new URL('accounts/insurer.json', ROOT), 'utf8')).accounts as { credNumber: number; address: string; key: string }[]).find((a) => a.credNumber === 0)!;
const pool = poolAcc.address;
const transfer = async (from: string, key: string, to: string, asset: string, amount: bigint, memo: string) => {
  const token = await sdk.Token.fromId(connect(), sdk.TokenId.fromString(asset));
  const h = await sdk.Token.transfer(token, sdk.AccountAddress.fromBase58(from), { recipient: sdk.AccountAddress.fromBase58(to), amount: sdk.TokenAmount.create(amount, 6), memo: sdk.CborMemo.fromString(memo) }, sdk.buildBasicAccountSigner(key), undefined, { autoScale: false, validate: true });
  return sdk.TransactionHash.toHexString(h);
};
// Any other seller prepays premiums: an EUDemo transfer to the pool with the memo "kuasa sd10 deposit",
// registered at POST /deposit (checked on-chain), is drawn down cover by cover.
// ponytail: an unused deposit is not refundable yet, and the pool's solvency counts it as an asset until drawn.
const DEPOSIT_MEMO = 'kuasa sd10 deposit';
const DEPOSIT_MEMO_CBOR = (0x60 + DEPOSIT_MEMO.length).toString(16) + Buffer.from(DEPOSIT_MEMO).toString('hex'); // a CBOR text string under 24 bytes
const DEPOSITS = new URL('insured-facilitator-deposits.json', ROOT);
const deposits: { credit: Record<string, string>; seen: string[] } = existsSync(DEPOSITS) ? JSON.parse(readFileSync(DEPOSITS, 'utf8')) : { credit: {}, seen: [] };
const saveDeposits = () => { const tmp = new URL('insured-facilitator-deposits.json.tmp', ROOT); writeFileSync(tmp, JSON.stringify(deposits, null, 1)); renameSync(tmp, DEPOSITS); };
const refund = (b: Booked) => { deposits.credit[b.merchant] = String(BigInt(deposits.credit[b.merchant] ?? 0) + BigInt(b.held!)); b.held = undefined; };
// an escrow nobody claimed goes back to the seller's deposit once the cover has ended
setInterval(() => {
  const ended = ledger.filter((b) => b.held && !b.claim && b.until !== undefined && Date.now() > b.until);
  if (!ended.length) return;
  ended.forEach(refund); saveDeposits(); saveLedger();
}, 5 * 60_000);
// An SD10 cover also escrows the call's price from the deposit: a seller whose key we do not hold could otherwise buy
// its own call from a second account, never deliver it, and claim the price from the providers' capital.
const fromDeposit = (b: Booked) => {
  const left = BigInt(deposits.credit[b.merchant] ?? 0), premium = BigInt(b.premium), held = b.service ? BigInt(b.amount ?? 0) : 0n;
  if (b.premiumTx || b.asset !== 'EUDemo' || premium <= 0n || left < premium + held) return false;
  deposits.credit[b.merchant] = String(left - premium - held);
  b.premiumTx = `deposit:${b.coverId}`; // no await between the check and the draw: never twice
  if (held) b.held = String(held);
  saveDeposits(); saveLedger();
  return true;
};
const collect = async (b: Booked) => {
  const key = merchantKeys.get(b.merchant);
  if (!key) { fromDeposit(b); return; }
  if (b.premiumTx || b.asset === 'CCD' || BigInt(b.premium) <= 0n) return;
  b.premiumTx = 'pending';
  try { b.premiumTx = await transfer(b.merchant, key, pool, b.asset, BigInt(b.premium), `kuasa premium x402:${b.coverId.slice(0, 16)}`); } catch (e) { b.premiumTx = undefined; console.error('[facilitator] premium', (e as Error).message); }
  saveLedger();
};
// x402 Bazaar-style discovery: every resource settled here, so buyer agents can find insured endpoints
type Listed = { resource: string; description?: string; mimeType?: string; accepts: { scheme: string; network: string; payTo: string; amount: string; asset: string }; service: boolean; lastSettled: number };
const listed = new Map<string, Listed>();
const SERVICES = new URL('insured-facilitator-services.json', ROOT);
const services = new Set<string>(existsSync(SERVICES) ? JSON.parse(readFileSync(SERVICES, 'utf8')) : []);
const owed = () => {
  const t: Record<string, Record<string, string>> = {};
  for (const b of ledger) if (!b.premiumTx || b.premiumTx === 'pending') (t[b.merchant] ??= {})[b.asset] = String(BigInt(t[b.merchant][b.asset] ?? 0) + BigInt(b.premium));
  return t;
};

const insure = (settle: { success: boolean; transaction: string; payer?: string; extensions?: Record<string, unknown> }, req: { network: string; asset: string; amount: string; payTo: string; extra?: { kuasaService?: boolean } }, sellerSigned = false) => {
  if (!settle.success) return settle;
  // `upto`: the settled amount is what the seller charged; the cover (and its premium) is for that, not the maximum
  const charged = (settle as { amount?: string }).amount;
  if (charged !== undefined && /^\d+$/.test(charged)) req = { ...req, amount: charged };
  const amount = BigInt(req.amount); // EUDemo and CCD are both 6 decimals, the unit coverQuote prices in
  const q = coverQuote({ limit: amount, days: 1, order: { amount }, mandate: { maxPerOrder: amount, categories: [] }, provenAgeAndResidency: true, ownerKind: 'business', incidents: 0, receipts: 0 });
  if ('refused' in q) return { ...settle, extensions: { ...settle.extensions, [COVER_EXTENSION]: { refused: q.refused } } };
  const cover = signCoverRecord(coverRecord({ requirements: req, settle, premium: q.premium, insurer: INSURER, now: Date.now(), service: sellerSigned && req.extra?.kuasaService === true && services.has(req.payTo) && settle.payer !== req.payTo }), coverKey);
  book(cover);
  void collect(ledger.find((b) => b.coverId === cover.record.coverId)!);
  return attachCover(settle, cover);
};

const send = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/supported') {
      const s = facilitator.getSupported();
      return send(res, 200, { ...s, kinds: s.kinds.map((k: { extra?: object }) => ({ ...k, extra: { ...k.extra, kuasaCover: { paidBy: 'merchant', publicKey: coverPub, insurer: INSURER } } })), extensions: [...s.extensions, COVER_EXTENSION] });
    }
    if (req.method === 'GET' && req.url === '/discovery/resources') return send(res, 200, { x402Version: 2, items: [...listed.values()].map((l) => ({ ...l, metadata: { kuasaCover: { insured: true, covers: l.service ? 'AM10, AM20, WI10, ML10, SD10' : 'AM10, AM20, WI10, ML10', paidBy: 'merchant' } } })) });
    if (req.method === 'GET' && req.url === '/cover-key') return send(res, 200, { alg: 'Ed25519', publicKey: coverPub, insurer: INSURER });
    if (req.method === 'GET' && req.url === '/ledger') return send(res, 200, { owed: owed(), deposits: deposits.credit, covers: ledger.length, collected: ledger.filter((b) => b.premiumTx && b.premiumTx !== 'pending').map((b) => ({ coverId: b.coverId, premium: b.premium, asset: b.asset, tx: b.premiumTx })), claims: ledger.filter((b) => b.claim).map((b) => ({ coverId: b.coverId, ...b.claim, payoutTx: b.claim!.payoutTx ?? null })) });
    if (req.method === 'POST' && ['/verify', '/settle', '/services', '/delivered', '/claim', '/deposit', '/deposit/withdraw'].includes(req.url ?? '')) {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) return send(res, 413, { error: 'body too large' }); }
      let body;
      try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'send a JSON body' }); }
      if (req.url === '/deposit/withdraw') {
        // the seller takes back what is left of its deposit (escrows for open covers stay); signed for this action only
        const seller = req.headers['x-kuasa-payer'] as string | undefined;
        if (!seller || !(await verifyPayerProof({ header: (n) => req.headers[n] as string | undefined, payer: seller, audience: AUDIENCE, accountInfo: (a) => connect().getAccountInfo(a), action: 'POST /deposit/withdraw', actionRequired: true }).catch(() => false))) return send(res, 403, { error: 'payer proof of the seller, bound to POST /deposit/withdraw, missing or invalid' });
        const amount = BigInt(deposits.credit[seller] ?? 0);
        if (amount <= 0n) return send(res, 400, { error: 'no deposit left' });
        deposits.credit[seller] = '0'; saveDeposits(); // before paying: never twice
        try { const tx = await transfer(pool, poolAcc.key, seller, 'EUDemo', amount, 'kuasa sd10 deposit withdrawal'); return send(res, 200, { seller, amount: String(amount), tx }); }
        catch (e) { deposits.credit[seller] = String(BigInt(deposits.credit[seller] ?? 0) + amount); saveDeposits(); return send(res, 502, { error: (e as Error).message }); }
      }
      if (req.url === '/deposit') {
        // credited to whoever sent the transfer: no signature needed, the chain says who paid
        const tx = String(body.tx ?? '');
        if (!/^[0-9a-f]{64}$/.test(tx)) return send(res, 400, { error: 'send { tx: <transfer hash> }' });
        if (deposits.seen.includes(tx)) return send(res, 409, { error: 'deposit already registered' });
        const st = await connect().getBlockItemStatus(sdk.TransactionHash.fromHexString(tx));
        if (st.status !== 'finalized' || !st.outcome) return send(res, 400, { error: 'transaction not finalized' });
        const events = ((st.outcome.summary as unknown as { events?: { tag: string; tokenId: string; from: { address: string }; to: { address: string }; amount: { value: string }; memo?: unknown }[] }).events ?? []).filter((e) => e.tag === 'TokenTransfer' && String(e.tokenId) === 'EUDemo' && String(e.to?.address) === pool);
        const memoHex = events.length === 1 ? (JSON.parse(JSON.stringify(events[0].memo ?? null)) as string | null) : null;
        if (!events.length || events.length > 1 || memoHex?.toLowerCase() !== DEPOSIT_MEMO_CBOR) return send(res, 400, { error: `not a single EUDemo transfer to the pool ${pool} with the memo "${DEPOSIT_MEMO}"` });
        if (deposits.seen.includes(tx)) return send(res, 409, { error: 'deposit already registered' }); // checked again after the awaits
        const seller = String(events[0].from.address);
        deposits.seen.push(tx);
        deposits.credit[seller] = String(BigInt(deposits.credit[seller] ?? 0) + BigInt(events[0].amount.value));
        saveDeposits();
        for (const b of ledger) if (b.merchant === seller && !b.premiumTx) fromDeposit(b); // premiums owed so far come out first
        return send(res, 200, { seller, credit: deposits.credit[seller], asset: 'EUDemo' });
      }
      if (req.url === '/services') {
        const seller = req.headers['x-kuasa-payer'] as string | undefined;
        if (!seller || !(await verifyPayerProof({ header: (n) => req.headers[n] as string | undefined, payer: seller, audience: AUDIENCE, accountInfo: (a) => connect().getAccountInfo(a) }).catch(() => false))) return send(res, 403, { error: 'payer proof of the seller account missing or invalid' });
        if (!services.has(seller)) { services.add(seller); writeFileSync(SERVICES, JSON.stringify([...services])); }
        return send(res, 200, { seller, sd10: true, note: 'payments to this account marked extra.kuasaService now carry SD10' });
      }
      if (req.url === '/delivered') {
        const b = ledger.find((x) => x.coverId === body.coverId);
        if (!b) return send(res, 404, { error: 'unknown cover' });
        // only the seller (the account the payment went to) can say it delivered
        const ok = await verifyPayerProof({ header: (n) => req.headers[n] as string | undefined, payer: b.merchant, audience: AUDIENCE, accountInfo: (a) => connect().getAccountInfo(a) });
        if (!ok) return send(res, 403, { error: 'payer proof of the seller (payTo) missing or invalid' });
        if (!b.claim && !b.deliveredAt) {
          b.deliveredAt = Date.now();
          // delivered in time: the escrowed price goes back to the seller's deposit
          if (b.held && b.deliveredAt <= b.at + SERVICE_DELIVERY_MS) { refund(b); saveDeposits(); }
          saveLedger();
        }
        return send(res, 200, { coverId: b.coverId, deliveredAt: b.deliveredAt, claim: b.claim ?? null });
      }
      if (req.url === '/claim') {
        const c = body.cover as SignedCoverRecord | undefined;
        if (!c || !verifyCoverRecord(c, coverPub)) return send(res, 400, { error: 'send { cover }: a cover record signed by this facilitator' });
        if (!c.record.terms.covers.includes(SERVICE_TERM)) return send(res, 400, { error: 'this cover does not include SD10: the seller did not mark the payment as a service (extra.kuasaService)' });
        // only the insured buyer files
        const buyer = await verifyPayerProof({ header: (n) => req.headers[n] as string | undefined, payer: c.record.payer, audience: AUDIENCE, accountInfo: (a) => connect().getAccountInfo(a) }).catch(() => false);
        if (!buyer) return send(res, 403, { error: 'payer proof of the buyer (the cover record payer) missing or invalid' });
        const b = ledger.find((x) => x.coverId === c.record.coverId);
        if (!b) return send(res, 404, { error: 'unknown cover' });
        const now = Date.now();
        if (b.claim) return send(res, 200, { owed: true, claim: b.claim });
        if (b.deliveredAt && b.deliveredAt <= b.at + SERVICE_DELIVERY_MS) return send(res, 200, { owed: false, reason: 'the seller confirmed delivery in time' });
        if (now < b.at + SERVICE_DELIVERY_MS) return send(res, 200, { owed: false, reason: `the seller has until ${new Date(b.at + SERVICE_DELIVERY_MS).toISOString()} to confirm delivery` });
        if (now > c.record.terms.validUntil) return send(res, 200, { owed: false, reason: 'cover expired' });
        b.claim = { amount: c.record.amount, at: now, reason: 'SD10' };
        saveLedger(); // before paying: never twice
        // paid from the pool only where the premium was collected on-chain; otherwise booked against the merchant
        // a seller whose key we hold pays from the pool (its premium was collected); a deposit seller only from its escrow
        const escrowed = !!b.held && BigInt(b.held) >= BigInt(c.record.amount);
        if (b.premiumTx && b.premiumTx !== 'pending' && c.record.payer && (merchantKeys.has(b.merchant) || escrowed)) {
          if (escrowed) b.claim.fromEscrow = true;
          try { b.claim.payoutTx = await transfer(pool, poolAcc.key, c.record.payer, b.asset, BigInt(c.record.amount), `kuasa sd10:${b.coverId.slice(0, 16)}`); if (escrowed) b.held = undefined; }
          catch (e) { console.error('[facilitator] sd10 payout', (e as Error).message); }
          saveLedger();
        }
        return send(res, 200, { owed: true, claim: b.claim, ...(b.claim.payoutTx ? {} : { note: 'booked against the merchant (its premium was not collected on-chain)' }) });
      }
      const { paymentPayload, paymentRequirements } = body;
      if (!paymentPayload || !paymentRequirements) return send(res, 400, { error: 'paymentPayload and paymentRequirements required' });
      if (req.url === '/verify') return send(res, 200, await facilitator.verify(paymentPayload, paymentRequirements));
      // SD10 needs the seller itself behind this settle (its payer proof for payTo): a buyer calling /settle
      // directly with extra.kuasaService cannot give itself service cover on someone else's sale
      const sellerSigned = req.headers['x-kuasa-payer'] === paymentRequirements.payTo && await verifyPayerProof({ header: (n) => req.headers[n] as string | undefined, payer: paymentRequirements.payTo, audience: AUDIENCE, accountInfo: (a) => connect().getAccountInfo(a) }).catch(() => false);
      // `upto`: the amount charged (and so the refund signed with the seller's key) is the seller's word, so only the
      // seller itself may settle one here; a buyer calling /settle with a lowered amount is refused
      if (paymentRequirements.scheme === 'upto' && !sellerSigned) return send(res, 403, { error: 'an upto settle needs a payer proof from the seller (x-kuasa-payer = payTo)' });
      const settled = insure(await facilitator.settle(paymentPayload, paymentRequirements), paymentRequirements, sellerSigned);
      const info = (paymentPayload as { resource?: { url?: string; description?: string; mimeType?: string } }).resource;
      // listed only when the seller signed this settle and a cover was issued; a URL stays with the payTo that listed it first
      const prev = typeof info?.url === 'string' ? listed.get(info.url) : undefined;
      if (settled.success && sellerSigned && settled.extensions?.[COVER_EXTENSION] && (!prev || prev.accepts.payTo === paymentRequirements.payTo) && typeof info?.url === 'string' && /^https:\/\//.test(info.url) && !/^https:\/\/(localhost|127\.|10\.|192\.168\.)/.test(info.url) && (prev || listed.size < 500)) {
        const { scheme, network, payTo, amount, asset } = paymentRequirements;
        listed.set(info.url, { resource: info.url.slice(0, 300), description: info.description?.slice(0, 200), mimeType: info.mimeType?.slice(0, 80), accepts: { scheme, network, payTo, amount, asset }, service: !!(settled.extensions?.[COVER_EXTENSION] as SignedCoverRecord | undefined)?.record?.terms.covers.includes(SERVICE_TERM), lastSettled: Date.now() });
      }
      return send(res, 200, settled);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    // a hash the node does not know is the caller's mistake, not the facilitator's
    const m = (e as Error).message;
    send(res, /not found/i.test(m) ? 404 : 500, { error: m });
  }
}).listen(PORT, process.env.HOST ?? '0.0.0.0', () => console.log(`insured facilitator on :${PORT}, cover key ${coverPub}`));
