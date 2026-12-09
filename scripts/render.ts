/**
 * One process for a 512 MB host (Render free): restores .kuasa from Postgres, runs the shop (4021) and
 * Kuasa Cover (4023) on localhost, and serves on $PORT:
 *   GET  /health  keep-alive target
 *   POST /try     the live parametric-claim demo (scripts/try.ts), streamed as text
 *   POST /mcp     the Kuasa MCP server over HTTP, as Bob's agent: point any MCP client (Claude) at it
 *   GET  /stats   live numbers: both insurers' pool and exposure (read from chain), live runs today, uptime
 *   POST /vp/request, /vp/verify   Verify & Access V1 with the visitor's own Concordium wallet (wallet.html)
 *   POST /owner/*  owner actions signed in the visitor's wallet, sponsored by Kuasa (owner.html)
 *   GET  /audit-record?payer=  one agent's audit record (policies, claims, decisions, transactions)
 *   POST /credential/issue   Kuasa Cover issues the caller's agent an "insured" Web3 ID credential for its live policy
 *   GET  /solvency, /capital, /book, /metrics, /reserves[/<account>[?root=<hash>]]  an insurer's capital views and claims book (?insurer=re for Kuasa Re)
 *   GET  /.well-known/agent-card.json  Kuasa Cover's A2A Agent Card
 *   GET  /price?amount=  the merchant-paid premium for one order, a signed quote binding for 15 minutes (checkout widget, docs/explorer/checkout.js)
 *   POST /record/issue       an agent's "clean record" credential (claims paid, orders, cover limit), from Kuasa's books
 *   GET  /record-deal        a seller that prices by that record, proven in zero knowledge (?tier=clean|covered)
 *   GET  /members            a seller that serves only insured agents, checked by a zero-knowledge "insured" proof
 *   POST /credential/verify  checks an agent's "insured" Web3 ID presentation (ZK) against Kuasa's CIS-4 registry
 *   GET  /reinsurance  the quota-share treaty Kuasa Cover cedes to Kuasa Re: owed to date, settlements
 * Kuasa Re (4024) runs in the same process too: its server module is loaded a second time under another
 * URL with its own configuration (only server.ts reads the environment; libraries are shared).
 * ponytail: one run at a time, one per IP per 15 minutes, 36 a day: each run spends testnet EUDemo.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as sdk from '@concordium/web-sdk';
import { connect } from '@kuasa/chain';
import { restore, startSync } from './state-sync.js';
import { verifyInsured } from './lib/insured-verify.js';

const PUBLIC_PORT = Number(process.env.PORT ?? 10000);
const ORIGINS = (process.env.KUASA_TRY_ORIGINS ?? 'https://kuasa-explorer.vercel.app').split(',');

process.env.KUASA_ISSUER_URL ??= `http://localhost:${PUBLIC_PORT}`; // agents here ask this process for credentials
if (process.env.DATABASE_URL && !(await restore())) throw new Error('no saved .kuasa in the database: seed it with state-sync.ts --push');
// the move to kuasa-cover v5 (scripts/migrate-v5.ts): applied once to this host's own state, whose other
// fields (mandates reissued here, books) are newer than the laptop's
{
  const { renameSync, writeFileSync } = await import('node:fs');
  const MIG = new URL('./lib/v5-migration.json', import.meta.url);
  const STATE = new URL('../.kuasa/state.json', import.meta.url);
  const st = JSON.parse(readFileSync(STATE, 'utf8'));
  const m = existsSync(MIG) ? JSON.parse(readFileSync(MIG, 'utf8')) : null;
  if (m && st.cover === m.coverV3) {
    Object.assign(st, { coverV3: st.cover, cover: m.cover, coverV3ModuleRef: st.coverModuleRef, coverModuleRef: m.coverModuleRef, marketContractV6: st.marketContract, marketContract: m.marketContract, marketModuleRef: m.marketModuleRef, certificates: { ...st.certificates, ...m.certificates }, certificateModuleRef: m.certificateModuleRef });
    st.market = st.market.map((x: { cover: string }) => (x.cover === m.reCoverV3 ? { ...x, coverV3: x.cover, cover: m.reCover } : x));
    for (const f of ['insurer-state', 'insurer2-state']) {
      const from = new URL(`../.kuasa/${f}.json`, import.meta.url);
      if (existsSync(from)) renameSync(from, new URL(`../.kuasa/${f}.v3.json`, import.meta.url)); // the v3 books, read for history
    }
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    console.log(`[migrate] kuasa-cover v5: Kuasa Cover <${m.cover},0>, Kuasa Re <${m.reCover},0>, market <${m.marketContract},0>`);
  }
  // ...then to v5.1 (scripts/migrate-v51.ts): the v5 books become the second archive, next to v3
  const MIG51 = new URL('./lib/v51-migration.json', import.meta.url);
  const m51 = existsSync(MIG51) ? JSON.parse(readFileSync(MIG51, 'utf8')) : null;
  if (m51 && st.cover === m51.coverV5) {
    Object.assign(st, { coverV5: st.cover, cover: m51.cover, coverV5ModuleRef: st.coverModuleRef, coverModuleRef: m51.coverModuleRef, marketContractV7: st.marketContract, marketContract: m51.marketContract, certificates: { ...st.certificates, ...m51.certificates } });
    st.market = st.market.map((x: { cover: string }) => (x.cover === m51.reCoverV5 ? { ...x, coverV5: x.cover, cover: m51.reCover } : x));
    for (const f of ['insurer-state', 'insurer2-state']) {
      const from = new URL(`../.kuasa/${f}.json`, import.meta.url);
      if (existsSync(from)) renameSync(from, new URL(`../.kuasa/${f}.v5.json`, import.meta.url));
    }
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    console.log(`[migrate] kuasa-cover v5.1: Kuasa Cover <${m51.cover},0>, Kuasa Re <${m51.reCover},0>, market <${m51.marketContract},0>`);
  }
  // ...then to v6 (scripts/migrate-v6.ts): registry v2 keeps receipts, claims without the operator; v5.1 is the third archive
  const MIG6 = new URL('./lib/v6-migration.json', import.meta.url);
  const m6 = existsSync(MIG6) ? JSON.parse(readFileSync(MIG6, 'utf8')) : null;
  if (m6 && st.cover === m6.coverV51) {
    Object.assign(st, { coverV51: st.cover, cover: m6.cover, coverV51ModuleRef: st.coverModuleRef, coverModuleRef: m6.coverModuleRef, registryV1: st.registry, registry: m6.registry, marketContractV8: st.marketContract, marketContract: m6.marketContract, certificates: { ...st.certificates, ...m6.certificates } });
    st.market = st.market.map((x: { cover: string }) => (x.cover === m6.reCoverV51 ? { ...x, coverV51: x.cover, cover: m6.reCover } : x));
    for (const f of ['insurer-state', 'insurer2-state']) {
      const from = new URL(`../.kuasa/${f}.json`, import.meta.url);
      if (existsSync(from)) renameSync(from, new URL(`../.kuasa/${f}.v51.json`, import.meta.url));
    }
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    console.log(`[migrate] kuasa-cover v6: Kuasa Cover <${m6.cover},0>, Kuasa Re <${m6.reCover},0>, registry v2 <${m6.registry},0>, market <${m6.marketContract},0>`);
  }
  // ...then to v7 (scripts/migrate-v7.ts): oracle-filed claims and a vote of the capital; v6 is the fourth archive
  const MIG7 = new URL('./lib/v7-migration.json', import.meta.url);
  const m7 = existsSync(MIG7) ? JSON.parse(readFileSync(MIG7, 'utf8')) : null;
  if (m7 && st.cover === m7.coverV6) {
    Object.assign(st, { coverV6: st.cover, cover: m7.cover, coverV6ModuleRef: st.coverModuleRef, coverModuleRef: m7.coverModuleRef, marketContractV9: st.marketContract, marketContract: m7.marketContract, certificates: { ...st.certificates, ...m7.certificates } });
    st.market = st.market.map((x: { cover: string }) => (x.cover === m7.reCoverV6 ? { ...x, coverV6: x.cover, cover: m7.reCover } : x));
    for (const f of ['insurer-state', 'insurer2-state']) {
      const from = new URL(`../.kuasa/${f}.json`, import.meta.url);
      if (existsSync(from)) renameSync(from, new URL(`../.kuasa/${f}.v6.json`, import.meta.url));
    }
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    console.log(`[migrate] kuasa-cover v7: Kuasa Cover <${m7.cover},0>, Kuasa Re <${m7.reCover},0>, market <${m7.marketContract},0>`);
  }
  // ...then to v8 (scripts/migrate-v8.ts): wrong items the contract checks, k-of-n oracles, the operator can object
  const MIG8 = new URL('./lib/v8-migration.json', import.meta.url);
  const m8 = existsSync(MIG8) ? JSON.parse(readFileSync(MIG8, 'utf8')) : null;
  if (m8 && st.cover === m8.coverV7) {
    Object.assign(st, { coverV7: st.cover, cover: m8.cover, coverV7ModuleRef: st.coverModuleRef, coverModuleRef: m8.coverModuleRef, marketContractV10: st.marketContract, marketContract: m8.marketContract, certificates: { ...st.certificates, ...m8.certificates } });
    st.market = st.market.map((x: { cover: string }) => (x.cover === m8.reCoverV7 ? { ...x, coverV7: x.cover, cover: m8.reCover } : x));
    for (const f of ['insurer-state', 'insurer2-state']) {
      const from = new URL(`../.kuasa/${f}.json`, import.meta.url);
      if (existsSync(from)) renameSync(from, new URL(`../.kuasa/${f}.v7.json`, import.meta.url));
    }
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    console.log(`[migrate] kuasa-cover v8: Kuasa Cover <${m8.cover},0>, Kuasa Re <${m8.reCover},0>, market <${m8.marketContract},0>`);
  }
  // ...then to v8.1 (scripts/migrate-v81.ts): the operator cannot judge a claim it objected to once countered
  const MIG81 = new URL('./lib/v81-migration.json', import.meta.url);
  const m81 = existsSync(MIG81) ? JSON.parse(readFileSync(MIG81, 'utf8')) : null;
  if (m81 && st.cover === m81.coverV8) {
    Object.assign(st, { coverV8: st.cover, cover: m81.cover, coverV8ModuleRef: st.coverModuleRef, coverModuleRef: m81.coverModuleRef, marketContractV11: st.marketContract, marketContract: m81.marketContract, certificates: { ...st.certificates, ...m81.certificates } });
    st.market = st.market.map((x: { cover: string }) => (x.cover === m81.reCoverV8 ? { ...x, coverV8: x.cover, cover: m81.reCover } : x));
    for (const f of ['insurer-state', 'insurer2-state']) {
      const from = new URL(`../.kuasa/${f}.json`, import.meta.url);
      if (existsSync(from)) renameSync(from, new URL(`../.kuasa/${f}.v8.json`, import.meta.url));
    }
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    console.log(`[migrate] kuasa-cover v8.1: Kuasa Cover <${m81.cover},0>, Kuasa Re <${m81.reCover},0>, market <${m81.marketContract},0>`);
  }
  // ...then to v8.2 (scripts/migrate-v82.ts): an operator that objected may still approve a countered claim
  const MIG82 = new URL('./lib/v82-migration.json', import.meta.url);
  const m82 = existsSync(MIG82) ? JSON.parse(readFileSync(MIG82, 'utf8')) : null;
  if (m82 && st.cover === m82.coverV81) {
    Object.assign(st, { coverV81: st.cover, cover: m82.cover, coverV81ModuleRef: st.coverModuleRef, coverModuleRef: m82.coverModuleRef, marketContractV12: st.marketContract, marketContract: m82.marketContract, certificates: { ...st.certificates, ...m82.certificates } });
    st.market = st.market.map((x: { cover: string }) => (x.cover === m82.reCoverV81 ? { ...x, coverV81: x.cover, cover: m82.reCover } : x));
    for (const f of ['insurer-state', 'insurer2-state']) {
      const from = new URL(`../.kuasa/${f}.json`, import.meta.url);
      if (existsSync(from)) renameSync(from, new URL(`../.kuasa/${f}.v81.json`, import.meta.url));
    }
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    console.log(`[migrate] kuasa-cover v8.2: Kuasa Cover <${m82.cover},0>, Kuasa Re <${m82.reCover},0>, market <${m82.marketContract},0>`);
  }
  if (st.marketContract) process.env.KUASA_MARKET = st.marketContract;
  process.env.KUASA_RE_COVER = st.market?.[0]?.cover ?? '13108';
}
// documents published from here (a mandate reissued by upkeep, its audit record) carry URIs a visitor can open
process.env.KUASA_PUBLIC_URL ??= `${(process.env.KUASA_PUBLIC_ORIGIN ?? 'https://kuasa-live.onrender.com').replace(/\/$/, '')}`;
process.env.HOST = '127.0.0.1';
process.env.PORT = '4021';
await import('../packages/shop/src/server.ts');
process.env.PORT = '4023';
// payer proofs made for the public origin (merchant-sponsored quotes through GET /cover/quote below) count at Kuasa Cover
process.env.KUASA_INSURER_PUBLIC_URL ??= process.env.KUASA_PUBLIC_ORIGIN ?? 'https://kuasa-live.onrender.com';
await import('../packages/insurer/src/server.ts');
// claims handler decisions a human took (lib/handler-decisions.json), applied through Kuasa Cover's console route,
// which only answers on localhost; a claim already decided answers 400 and is left as it is
setTimeout(async () => {
  const { decisions } = JSON.parse(readFileSync(new URL('./lib/handler-decisions.json', import.meta.url), 'utf8')) as { decisions: { cover?: string; claimId: string; approve: boolean }[] };
  const live = JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')).cover as string;
  for (const d of decisions.filter((x) => x.cover === live)) { // a claim id means something only on its own book
    const r = await fetch(`http://localhost:4023/claims/${d.claimId}/decision`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-kuasa-console': '1' }, body: JSON.stringify({ approve: d.approve }) }).catch(() => null);
    console.log(`[handler] claim ${d.claimId} ${d.approve ? 'approve' : 'close'}: HTTP ${r?.status ?? '-'} ${r ? (await r.text()).slice(0, 200) : 'no answer'}`);
  }
}, 90_000);
// Kuasa Re: the same module under another URL, so its top level runs again with Re's settings
delete process.env.KUASA_JURORS;
Object.assign(process.env, { PORT: '4024', KUASA_PROFILE: 'insurer2', KUASA_COVER_INDEX: process.env.KUASA_RE_COVER, KUASA_STATE_FILE: 'insurer2-state.json', KUASA_CAPITAL_FILE: 'capital2.json', KUASA_INSURER_URL: 'http://localhost:4024', KUASA_PRICE_BPS: '8500', KUASA_WATCH_MS: '30000' });
await import(new URL('../packages/insurer/src/server.ts?insurer=re', import.meta.url).href);
// the insured x402 facilitator (sidecar on 4030, public under /facilitator/)
process.env.PORT = '4030';
await import('./insured-facilitator.ts');
if (process.env.DATABASE_URL) startSync();
// quota-share reinsurance between the two insurers: settled 10 minutes after start, then daily (idempotent:
// each run pays only what earlier settlements have not)
const { settleReinsurance, reinsuranceStatement } = await import('./reinsurance-settle.js');
const settle = () => settleReinsurance().catch((e: Error) => console.error('[reinsurance]', e.message));
setTimeout(settle, 10 * 60_000);
// "insured" Web3 ID credentials end with their policy: checked every 10 minutes, revoked by the issuer account
const { revokeEnded } = await import('./lib/insured-verify.js');
const { loadProfile } = await import('./lib/identity.js');
const credIssuer = loadProfile('insurer').accounts.find((a) => a.credNumber === 1)!;
const { wallet } = await import('@kuasa/chain');
const { issueInsured } = await import('./lib/insured-issue.js');
const { issueRecord, recordRegistry } = await import('./lib/record-issue.js');
const { verifyPayerProof } = await import('@kuasa/merchant');
const PUBLIC_ORIGIN = (process.env.KUASA_PUBLIC_ORIGIN ?? 'https://kuasa-live.onrender.com').replace(/\/$/, '');
const { requireCover } = await import('@kuasa/merchant');
const { quote: coverQuote } = await import('@kuasa/cover');
const { verifyRecord, challengeStore, RECORD_PROOF_HEADER, RECORD_CHALLENGE_HEADER } = await import('@kuasa/merchant');
const recordChallenges = challengeStore();
/** An agent payer's record in both insurers' books (their GET /record/<payer>, read from the cover contracts). */
async function bookRecords(payer: string) {
  const books = await Promise.all([4023, 4024].map((p) => fetch(`http://localhost:${p}/record/${payer}`, { signal: AbortSignal.timeout(60_000) }).then((r) => r.json() as Promise<{ claimsPaid: number; policies: number; liveLimit: string; liveUntil: number | null; since: number | null; error?: string }>)));
  if (books.some((b) => b.error)) throw new Error(books.find((b) => b.error)!.error);
  return books;
}
const { revokeStaleRecords } = await import('./lib/record-issue.js');
setInterval(() => revokeStaleRecords(wallet(credIssuer.address, credIssuer.key), async (payer) => {
  const b = await bookRecords(payer);
  return { claimsPaid: b.reduce((n, x) => n + x.claimsPaid, 0), limit: b.reduce((m, x) => (BigInt(x.liveLimit) > m ? BigInt(x.liveLimit) : m), 0n) };
}).catch((e: Error) => console.error('[records]', e.message)), 10 * 60_000);
const membersOnly = requireCover({ grpc: connect() as never, audience: PUBLIC_ORIGIN, proof: 'web3id' });
const CRED_DAILY = 20; // each issuance is a registry transaction from Kuasa Cover's operator
let credIssuedToday = 0;
setInterval(() => { credIssuedToday = 0; }, 86_400_000);
setInterval(() => revokeEnded(wallet(credIssuer.address, credIssuer.key)).catch((e: Error) => console.error('[credentials]', e.message)), 10 * 60_000);
setInterval(settle, 86_400_000);
const { runTry } = await import('./try.js');
// bring your own agent: Claude (or any MCP client) drives Bob's insured agent against the hosted shop and insurers
const { KuasaAgent } = await import('../packages/agent/src/client.ts');
const { serveHttp } = await import('../packages/agent/src/mcp-server.ts');
let bobAgent = KuasaAgent.fromDemo('bob', 'http://localhost:4021', 'http://localhost:4023');
// every visitor's Claude shares Bob's agent: keep it able to run the guide's flow (wallet, cover, mandate).
// Skipped while a visitor is using it, so a policy is never cancelled under someone's purchase.
const { upkeep } = await import('./lib/demo-upkeep.js');
let mcpAt = 0;
const tidyBob = () => { if (Date.now() - mcpAt < 5 * 60_000) return; upkeep('bob', () => bobAgent.coverStatus()).then((done) => {
  if (done.length) { bobAgent = KuasaAgent.fromDemo('bob', 'http://localhost:4021', 'http://localhost:4023'); console.log(`[mcp-agent] ${done.join('; ')}`); }
}).catch((e: Error) => console.error('[mcp-agent] upkeep', e.message)); };
setTimeout(tidyBob, 2 * 60_000);
setInterval(tidyBob, 20 * 60_000);
const SPEND_DAILY = 40; // purchases, premiums and claims through /mcp per day (the mandate caps the budget too)
let spendDay = '', spent = 0;
const spend = (tool: string) => {
  const d = new Date().toISOString().slice(0, 10);
  if (d !== spendDay) { spendDay = d; spent = 0; }
  if (spent >= SPEND_DAILY) return `today's ${SPEND_DAILY} paid actions on the hosted demo are used up (${tool} refused); read-only tools still work`;
  spent++;
  return null;
};

const DAILY = 36;
// wallet proofs: each request and each audit anchor is a testnet transaction from the verifier, so cap them
const { anchorWalletRequest, checkWalletPresentation } = await import('./lib/wallet-vp.js');
const VP_DAILY = 30;
const { prepareOwnerTx, agentsOf, getTestEudemo, preparePremium, issueOwnerCover } = await import('./lib/owner-tx.js');
const eudemoGiven = new Set<string>();
const OWNER_DAILY = 60;
let ownerDay = '', ownerToday = 0;
const ownerLastByIp = new Map<string, number>();
let vpDay = '', vpToday = 0;
const vpRequests = new Map<string, { at: number; request: unknown; account: string; tries: number }>(); // random session -> request, 30 min
const vpLastByIp = new Map<string, number>();
/**
 * The visitor's address. Render sits behind Cloudflare: X-Forwarded-For is "client, cf-edge, render-lb", so
 * its last entry is an internal balancer that changes per request (useless as a key), and its first entry
 * can be forged. Cloudflare overwrites CF-Connecting-IP with the address it saw, so that is the key.
 */
function clientIp(req: import('node:http').IncomingMessage) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf;
  return String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',').map((x) => x.trim()).at(-3) ?? 'unknown';
}
async function readJson(req: import('node:http').IncomingMessage, max: number): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > max) return null; chunks.push(c as Buffer); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}
/** The demo agent's EUDemo balance, read from the chain at most once a minute. */
let balance = { at: 0, eudemo: 0 };
async function agentBalance() {
  if (Date.now() - balance.at < 60_000) return balance.eudemo;
  const st = JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { mandates: Record<string, { payer: string }> };
  const info = await connect().getAccountInfo(sdk.AccountAddress.fromBase58(st.mandates.alice.payer));
  const t = (info as unknown as { accountTokens?: { id: unknown; state: { balance: { value: bigint | string } } }[] }).accountTokens?.find((x) => String(x.id) === 'EUDemo');
  balance = { at: Date.now(), eudemo: Number(BigInt(t?.state.balance.value ?? 0)) / 1e6 };
  return balance.eudemo;
}
let running = false;
const lastByIp = new Map<string, number>();
let day = '', today = 0;
createServer(async (req, res) => {
  const origin = req.headers.origin ?? '';
  if (ORIGINS.includes(origin)) res.setHeader('access-control-allow-origin', origin);
  if (req.method === 'OPTIONS') { res.setHeader('access-control-allow-methods', 'POST'); res.setHeader('access-control-allow-headers', 'content-type'); res.end(); return; }
  if (req.method === 'POST' && (req.url === '/owner/prepare' || req.url === '/owner/agents' || req.url === '/owner/status' || req.url === '/owner/eudemo' || req.url === '/owner/cover')) {
    // owner actions signed in the owner's wallet; Kuasa sponsors the fee (each is a testnet transaction, so capped)
    res.setHeader('content-type', 'application/json');
    const fail = (code: number, error: string) => { res.statusCode = code; res.end(JSON.stringify({ error })); };
    if (!ORIGINS.includes(origin)) return fail(403, 'owner actions start from https://kuasa-explorer.vercel.app/owner.html');
    const body = await readJson(req, 60_000);
    if (!body || typeof body.account !== 'string') return fail(400, 'account (base58) required');
    try {
      if (req.url === '/owner/agents') { res.end(JSON.stringify({ agents: await agentsOf(body.account) })); return; }
      if (req.url === '/owner/status') {
        if (typeof body.hash !== 'string' || !/^[0-9a-f]{64}$/.test(body.hash)) return fail(400, 'hash: 64 hex characters');
        const s = await connect().getBlockItemStatus(sdk.TransactionHash.fromHexString(body.hash));
        const sum = s.status === 'finalized' ? (s.outcome.summary as unknown as Record<string, unknown>) : null;
        res.end(JSON.stringify({ status: s.status, rejected: !!sum && (sum.transactionType === 'failed' || 'rejectReason' in sum) }));
        return;
      }
      const d = new Date().toISOString().slice(0, 10);
      if (d !== ownerDay) { ownerDay = d; ownerToday = 0; }
      if (ownerToday >= OWNER_DAILY) return fail(429, `today's ${OWNER_DAILY} sponsored owner actions on the hosted demo are used up`);
      const ip = clientIp(req);
      if (Date.now() - (ownerLastByIp.get(ip) ?? 0) < 15_000) return fail(429, 'one owner action per 15 seconds from the same address');
      ownerLastByIp.set(ip, Date.now()); if (ownerLastByIp.size > 5000) ownerLastByIp.clear();
      ownerToday++;
      if (req.url === '/owner/eudemo') {
        if (eudemoGiven.has(body.account)) return fail(429, 'this account already received test EUDemo from the hosted demo');
        if (typeof body.presentation !== 'string') return fail(400, 'presentation: the EU-nationality proof from the wallet (JSON string)');
        const r = await getTestEudemo(connect(), body.account, body.presentation);
        eudemoGiven.add(body.account);
        res.end(JSON.stringify(r)); return;
      }
      if (req.url === '/owner/cover') {
        res.end(JSON.stringify(await issueOwnerCover(connect(), body.account, String(body.mandateId), String(body.agentToken), String(body.premiumTx)))); return;
      }
      if (body.action === 'premium') { res.end(JSON.stringify(await preparePremium(connect(), body.account, String(body.mandateId)))); return; }
      res.end(JSON.stringify(await prepareOwnerTx(connect(), body.account, String(body.action), { agentToken: typeof body.agentToken === 'string' ? body.agentToken : undefined, mandateId: typeof body.mandateId === 'string' ? body.mandateId : undefined })));
    } catch (e) { fail(400, (e as Error).message.slice(0, 300)); }
    return;
  }
  if (req.method === 'POST' && (req.url === '/vp/request' || req.url === '/vp/verify')) {
    res.setHeader('content-type', 'application/json');
    const fail = (code: number, error: string) => { res.statusCode = code; res.end(JSON.stringify({ error })); };
    const body = await readJson(req, 200_000);
    if (!body) return fail(400, 'bad or oversized JSON');
    const grpc = connect();
    try {
      if (req.url === '/vp/request') {
        const d = new Date().toISOString().slice(0, 10);
        if (d !== vpDay) { vpDay = d; vpToday = 0; }
        if (!ORIGINS.includes(origin)) return fail(403, 'wallet proofs start from https://kuasa-explorer.vercel.app/wallet.html');
        const ip = clientIp(req);
        if (Date.now() - (vpLastByIp.get(ip) ?? 0) < 60_000) return fail(429, 'one wallet proof request per minute from the same address');
        if (vpToday >= VP_DAILY) return fail(429, `today's ${VP_DAILY} wallet proofs on the hosted demo are used up`);
        if (typeof body.account !== 'string') return fail(400, 'account (base58) required');
        vpLastByIp.set(ip, Date.now());
        if (vpLastByIp.size > 5000) vpLastByIp.clear();
        vpToday++;
        const agentToken = typeof body.agentToken === 'string' ? body.agentToken : undefined;
        // a proof bound to an agent only for the account that owns it (and it is not revoked) in the Agent Registry
        if (agentToken && !(await agentsOf(body.account)).some((a) => a.tokenHex === agentToken && a.status !== 'Revoked')) return fail(403, 'that agent is not yours in the Agent Registry');
        const r = await anchorWalletRequest(grpc, body.account, agentToken);
        for (const [k, v] of vpRequests) if (Date.now() - v.at > 30 * 60_000) vpRequests.delete(k);
        const session = crypto.randomUUID(); // unguessable: only the page that asked can answer
        vpRequests.set(session, { at: Date.now(), request: r.request, account: body.account, tries: 0 });
        res.end(JSON.stringify({ ...r, session }));
      } else {
        const held = typeof body.session === 'string' ? vpRequests.get(body.session) : undefined;
        if (!held) return fail(404, 'unknown or expired request: ask for a new one');
        // claim the session before any async work: concurrent answers cannot both anchor an audit record
        vpRequests.delete(body.session as string);
        const r = await checkWalletPresentation(grpc, held.request, body.presentation, held.account).catch((e) => ({ verified: false as const, error: (e as Error).message.slice(0, 300) }));
        if (!r.verified && ++held.tries < 3) vpRequests.set(body.session as string, held); // a failed answer may retry, 3 times
        res.end(JSON.stringify(r));
      }
    } catch (e) { fail(400, (e as Error).message.slice(0, 300)); }
    return;
  }
  if (req.method === 'GET' && req.url === '/health') { res.end('ok'); return; }
  if (req.method === 'GET' && /^\/kuasa\/[a-z0-9_-]+\/[a-z0-9_.-]+\.json$/.test(req.url ?? '') && !req.url!.includes('..')) {
    // public: the shop's published documents (mandates, the audit records they cite, agent cards), as their URIs name them
    const r = await fetch(`http://localhost:4021${req.url}`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(r ? await r.text() : JSON.stringify({ error: 'shop unavailable' }));
    return;
  }
  if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
    // public: Kuasa Cover's A2A Agent Card, as the insurer serves it (Kuasa Re has none of its own)
    const r = await fetch('http://localhost:4023/.well-known/agent-card.json', { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(r ? await r.text() : JSON.stringify({ error: 'insurer unavailable' }));
    return;
  }
  if (req.method === 'GET' && (req.url === '/facilitator' || req.url === '/facilitator/')) {
    // the base URL a seller configures; opened in a browser it says what lives under it instead of "not found"
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(JSON.stringify({ facilitator: 'Kuasa insured x402 facilitator: set this URL as your facilitator; every payment it settles carries a signed cover', endpoints: ['GET /supported', 'GET /cover-key', 'POST /verify', 'POST /settle', 'POST /services', 'POST /delivered', 'POST /claim', 'POST /deposit'], docs: 'https://github.com/PugarHuda/kuasa/blob/main/docs/INTEGRATIONS.md' }, null, 2));
    return;
  }
  const fac = /^\/facilitator(\/(supported|cover-key|ledger|verify|settle|services|delivered|claim|deposit|deposit\/withdraw|discovery\/resources))$/.exec(req.url ?? '');
  if (fac) {
    // public: the insured x402 facilitator, a drop-in for a seller's facilitator URL (https://…/facilitator)
    const chunks: Buffer[] = [];
    if (req.method === 'POST') for await (const c of req) { chunks.push(c as Buffer); if (chunks.reduce((n, b) => n + b.length, 0) > 1_000_000) { res.statusCode = 413; res.end('too large'); return; } }
    const r = await fetch(`http://localhost:4030${fac[1]}`, { method: req.method, headers: { 'content-type': 'application/json', ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith('x-kuasa-payer')) as [string, string][]) }, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, signal: AbortSignal.timeout(120_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(r ? await r.text() : JSON.stringify({ error: 'facilitator unavailable' }));
    return;
  }
  if (req.method === 'POST' && /^\/claims\/\d{1,12}\/evidence$/.test(req.url ?? '')) {
    // public: a claimant that filed on-chain itself (keeper.ts --self) hands in its evidence; the insurer checks its proof
    const chunks: Buffer[] = [];
    for await (const c of req) { chunks.push(c as Buffer); if (chunks.reduce((n, b) => n + b.length, 0) > 32_000) { res.statusCode = 413; res.end('too large'); return; } }
    const fwd = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith('x-kuasa-payer')) as [string, string][]);
    // Kuasa Re's claims go to Kuasa Re: the body names the cover contract the claim was filed on
    const coverOf = (() => { try { return String(JSON.parse(Buffer.concat(chunks).toString()).cover); } catch { return ''; } })();
    const r = await fetch(`http://localhost:${coverOf === String(process.env.KUASA_RE_COVER) ? 4024 : 4023}${req.url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...fwd }, body: Buffer.concat(chunks), signal: AbortSignal.timeout(120_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    res.setHeader('content-type', 'application/json');
    res.end(r ? await r.text() : JSON.stringify({ error: 'insurer unavailable: run the keeper again later, the claim stays filed on-chain' }));
    return;
  }
  if (req.method === 'GET' && req.url?.startsWith('/cover/buy?')) {
    // public: paying a quote over x402 (the quote came through /cover/quote above); the paywall itself is the insurer's
    const fwd = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith('payment-') || k.startsWith('x-payment') || k.startsWith('x-kuasa-')) as [string, string][]);
    const r = await fetch(`http://localhost:4023${req.url}`, { headers: fwd, signal: AbortSignal.timeout(180_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    r?.headers.forEach((v, k) => { if (k.startsWith('payment-') || k.startsWith('x-payment') || k === 'content-type' || k === 'access-control-expose-headers') res.setHeader(k, v); });
    res.end(r ? Buffer.from(await r.arrayBuffer()) : JSON.stringify({ error: 'insurer unavailable' }));
    return;
  }
  if (req.method === 'GET' && req.url?.startsWith('/cover/quote?')) {
    // public for merchant-sponsored order cover only (a checkout, or a coverholder binding it): the sponsor's proof is
    // checked here first, so an anonymous caller cannot make the insurer price anything
    const sp = new URL(req.url, 'http://x').searchParams, sponsor = sp.get('sponsor') ?? '';
    const header = (n: string) => { const v = req.headers[n]; return Array.isArray(v) ? v[0] : v; };
    const ok = /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(sponsor) && sp.has('order') && await verifyPayerProof({ header, payer: sponsor, audience: PUBLIC_ORIGIN, accountInfo: (a) => connect().getAccountInfo(a), action: 'GET /cover/quote', actionRequired: true }).catch(() => false);
    res.setHeader('content-type', 'application/json');
    if (!ok) { res.statusCode = 401; res.end(JSON.stringify({ refused: 'public quotes are merchant-sponsored order cover: name sponsor and order, and sign with the sponsor key, bound to GET /cover/quote (x-kuasa-payer*, x-kuasa-payer-action)' })); return; }
    const fwd = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith('x-kuasa-') || k === 'x-ap2-intent-mandate') as [string, string][]);
    const r = await fetch(`http://localhost:4023${req.url}`, { headers: fwd, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    res.end(r ? await r.text() : JSON.stringify({ error: 'insurer unavailable' }));
    return;
  }
  if (req.method === 'GET' && /^\/(solvency|capital|book|sla|metrics|subrogation|alerts|discovery\/resources|coverholders|coverholders\/[a-z0-9-]{1,40}\/bordereau|products|(?:risk|record)\/[1-9A-HJ-NP-Za-km-z]{50}|reserves(\/[1-9A-HJ-NP-Za-km-z]{50}(\?root=[0-9a-f]{64})?)?)([?&]insurer=re)?$/.test(req.url ?? '')) {
    // public, read-only: an insurer's solvency (SCR, stress tests), capital (unit price) and proof of reserves
    const u = new URL(req.url!, 'http://x');
    const root = u.searchParams.get('root'); // a vote's snapshot root (checked by the pattern above)
    const r = await fetch(`http://localhost:${u.searchParams.get('insurer') === 're' ? 4024 : 4023}${u.pathname}${root ? `?root=${root}` : ''}`, { signal: AbortSignal.timeout(90_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(r ? await r.text() : JSON.stringify({ error: 'insurer unavailable' }));
    return;
  }
  if (req.method === 'GET' && req.url === '/stats') {
    // public, read-only: what the hosted insurers hold and owe right now, from their own solvency views
    const get = (u: string) => fetch(u, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).catch(() => null);
    const [kuasaCover, kuasaRe] = await Promise.all([get('http://localhost:4023/solvency'), get('http://localhost:4024/solvency')]);
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(JSON.stringify({ at: new Date().toISOString(), uptimeSeconds: Math.round(process.uptime()), liveRunsToday: day === new Date().toISOString().slice(0, 10) ? today : 0, paidActionsTodayViaMcp: spendDay === new Date().toISOString().slice(0, 10) ? spent : 0, insurers: { kuasaCover, kuasaRe } }, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
    return;
  }
  if (req.method === 'GET' && req.url?.startsWith('/audit-record?')) {
    // public, read-only: one agent's audit record from Kuasa Cover (policies, claims, decisions, transactions)
    const sp = new URL(req.url, 'http://x').searchParams, q = sp.get('payer') ?? '', csv = sp.get('format') === 'csv';
    const r = await fetch(`http://localhost:4023/audit-record?payer=${encodeURIComponent(q)}${csv ? '&format=csv' : ''}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    res.statusCode = r?.status ?? 502;
    res.setHeader('content-type', csv && r?.ok ? 'text/csv' : 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(r ? await r.text() : JSON.stringify({ error: 'insurer unavailable' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/credential/issue') {
    // an insured agent asks for its "insured" credential: { policyId, holder } signed with its payer proof
    // (x-kuasa-payer*, audience this service); Kuasa Cover registers it in its CIS-4 registry and returns the
    // values, randomness and signature the agent keeps to prove "insured" in zero knowledge later
    res.setHeader('content-type', 'application/json');
    const body = await readJson(req, 4_000) as { policyId?: string; holder?: string } | null;
    try {
      const payer = String(req.headers['x-kuasa-payer'] ?? '');
      const header = (n: string) => { const v = req.headers[n]; return Array.isArray(v) ? v[0] : v; };
      if (!payer || !(await verifyPayerProof({ header, payer, audience: [PUBLIC_ORIGIN, `http://localhost:${PUBLIC_PORT}`], accountInfo: (a) => connect().getAccountInfo(a) }))) throw new Error('payer proof missing or invalid (x-kuasa-payer*)');
      if (!/^\d{1,19}$/.test(body?.policyId ?? '')) throw new Error('send { policyId, holder }');
      if (credIssuedToday >= CRED_DAILY) throw new Error("today's credential issuance on the hosted demo is used up");
      const issuer = wallet(credIssuer.address, credIssuer.key);
      // a slot is taken right before the registry transaction (synchronously, so parallel requests cannot pass the cap);
      // the policy, payer and one-per-policy checks run first
      res.end(JSON.stringify(await issueInsured({ issuer, cover: String(JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')).cover), policyId: BigInt(body!.policyId!), holder: String(body!.holder ?? ''), payer, beforeSubmit: () => { if (credIssuedToday >= CRED_DAILY) throw new Error('credential quota used up'); credIssuedToday++; } })));
    } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ error: (e as Error).message.slice(0, 300) })); }
    return;
  }
  if (req.method === 'POST' && req.url === '/record/issue') {
    // { holder } with the payer proof; the record itself comes from Kuasa's books, never from the request:
    // paid claims and policies from both insurers' cover contracts, orders from this shop's anchored receipts
    res.setHeader('content-type', 'application/json');
    const body = await readJson(req, 2_000) as { holder?: string } | null;
    try {
      const payer = String(req.headers['x-kuasa-payer'] ?? '');
      const header = (n: string) => { const v = req.headers[n]; return Array.isArray(v) ? v[0] : v; };
      if (!payer || !(await verifyPayerProof({ header, payer, audience: [PUBLIC_ORIGIN, `http://localhost:${PUBLIC_PORT}`], accountInfo: (a) => connect().getAccountInfo(a) }))) throw new Error('payer proof missing or invalid (x-kuasa-payer*)');
      if (credIssuedToday >= CRED_DAILY) throw new Error("today's credential issuance on the hosted demo is used up");
      const books = await bookRecords(payer);
      const since = books.map((b) => b.since).filter((x): x is number => x !== null);
      if (!since.length) throw new Error('no policy with a Kuasa insurer: nothing to record');
      const receipts = existsSync(new URL('../.kuasa/shop-receipts.json', import.meta.url)) ? (JSON.parse(readFileSync(new URL('../.kuasa/shop-receipts.json', import.meta.url), 'utf8')) as { payer?: string }[]) : [];
      const history = { claimsPaid: books.reduce((n, b) => n + b.claimsPaid, 0), ordersCovered: receipts.filter((r) => r.payer === payer).length, limit: books.reduce((m, b) => (BigInt(b.liveLimit) > m ? BigInt(b.liveLimit) : m), 0n), since: new Date(Math.min(...since)), ...(books.some((b) => b.liveUntil) ? { until: new Date(Math.max(...books.map((b) => b.liveUntil ?? 0))) } : {}) };
      res.end(JSON.stringify(await issueRecord({ issuer: wallet(credIssuer.address, credIssuer.key), payer, holder: String(body?.holder ?? ''), history, beforeSubmit: () => { if (credIssuedToday >= CRED_DAILY) throw new Error('credential quota used up'); credIssuedToday++; } }), (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
    } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ error: (e as Error).message.slice(0, 300) })); }
    return;
  }
  if (req.method === 'GET' && req.url?.startsWith('/record-deal')) {
    // a seller that prices by the agent's record without seeing it: "clean" = no paid claim and cover of at least
    // 10 EUDemo (15% off), "covered" = cover of at least 10 EUDemo (5% off). 401 + challenge, then the ZK proof
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-expose-headers', '*');
    res.setHeader('content-type', 'application/json');
    const tier = new URL(req.url, 'http://x').searchParams.get('tier') === 'clean' ? 'clean' : 'covered';
    const ask = { minLimit: 10_000_000n, ...(tier === 'clean' ? { maxClaimsPaid: 0 } : {}) };
    const proof = req.headers[RECORD_PROOF_HEADER] as string | undefined;
    const challenge = String(req.headers[RECORD_CHALLENGE_HEADER] ?? '');
    if (!proof) { res.statusCode = 401; res.setHeader(RECORD_CHALLENGE_HEADER, recordChallenges.issue()); res.end(JSON.stringify({ ask: { tier, maxClaimsPaid: ask.maxClaimsPaid ?? null, minLimit: String(ask.minLimit) }, how: `answer with a KuasaAgentRecordCredential presentation in ${RECORD_PROOF_HEADER}` })); return; }
    if (!recordChallenges.take(challenge)) { res.statusCode = 401; res.end(JSON.stringify({ error: 'challenge unknown, used or expired: ask again' })); return; }
    const r = await verifyRecord(connect() as never, Buffer.from(proof, 'base64url').toString('utf8'), challenge, { ...ask, registry: { index: BigInt(recordRegistry()), subindex: 0n } }).catch((e: Error) => ({ valid: false, error: e.message.slice(0, 200) }));
    if (!(r as { valid: boolean }).valid) { res.statusCode = 403; res.end(JSON.stringify({ error: 'record proof not valid', detail: r }, (_k, v) => (typeof v === 'bigint' ? String(v) : v))); return; }
    res.end(JSON.stringify({ tier, deal: tier === 'clean' ? '15% off: a claim-free agent with real cover' : '5% off: an agent with real cover', learned: tier === 'clean' ? 'no paid claim, cover limit at least 10 EUDemo; nothing else' : 'cover limit at least 10 EUDemo; nothing else' }));
    return;
  }
  if (req.method === 'GET' && req.url?.startsWith('/price?')) {
    // public, read-only: the per-order premium a merchant would pay to insure an order of this amount, from the
    // same pricing model as a real quote with neutral risk inputs (a real quote also prices the agent itself)
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    const eur = Number(new URL(req.url, 'http://x').searchParams.get('amount'));
    if (!(eur > 0 && eur <= 10_000)) { res.statusCode = 400; res.end(JSON.stringify({ error: 'amount: EUR, more than 0 and at most 10000' })); return; }
    const amount = BigInt(Math.round(eur * 1e6));
    const q = coverQuote({ limit: amount, days: 1, order: { amount }, mandate: { maxPerOrder: amount, categories: [] }, provenAgeAndResidency: true, ownerKind: 'business', incidents: 0, receipts: 0 });
    if ('refused' in q) { res.end(JSON.stringify(q)); return; }
    // binding for 15 minutes: signed with the insured facilitator's cover key (GET /facilitator/cover-key), so a
    // merchant can hold the insurer to this premium for an order of this amount
    // redeemable only when it names the merchant (sponsor account) and the order: GET /price?amount=&merchant=&order=
    const sp = new URL(req.url, 'http://x').searchParams;
    const merchant = sp.get('merchant') ?? undefined, order = sp.get('order') ?? undefined;
    if ((merchant && !/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(merchant)) || (order && !/^[0-9a-f]{64}$/.test(order))) { res.statusCode = 400; res.end(JSON.stringify({ error: 'merchant: account address; order: 64-hex order reference' })); return; }
    const terms = { amount: String(amount), premium: String(q.premium), asset: 'EUDemo', paidBy: 'merchant', expires: Date.now() + 15 * 60_000, ...(merchant && order ? { merchant, order } : {}) };
    const { sign, createPrivateKey } = await import('node:crypto');
    const signature = sign(null, Buffer.from(JSON.stringify(terms)), createPrivateKey(readFileSync(new URL('../.kuasa/insured-facilitator-key.pem', import.meta.url)))).toString('hex');
    res.end(JSON.stringify({ amount: eur, premium: Number(q.premium) / 1e6, asset: 'EUDemo', paidBy: 'merchant', covers: ['AM10 duplicate order', 'AM20 outside intent', 'WI10 wrong item', 'ML10 merchant loss'], binding: { terms, signature, alg: 'Ed25519 over JSON.stringify(terms)', key: `${PUBLIC_ORIGIN}/facilitator/cover-key` } }));
    return;
  }
  if (req.method === 'GET' && req.url === '/members') {
    // a seller that serves insured agents only, without learning who they are: 401 + challenge, then the
    // agent's zero-knowledge "insured" presentation (requireCover proof: 'web3id', @kuasa/merchant)
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-expose-headers', '*');
    await membersOnly(req as never, res as never, (e) => {
      res.setHeader('content-type', 'application/json');
      if (e) { res.statusCode = 500; res.end(JSON.stringify({ error: (e as Error).message })); return; }
      res.end(JSON.stringify({ welcome: 'insured agent', deal: 'members price: 10% off bread', learned: 'only that a market insurer covers this agent past today (no policy, no account)' }));
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/credential/verify') {
    // public: a shop checks an agent's "insured" Web3 ID presentation (zero knowledge, CIS-4 registry run by
    // Kuasa Cover): the proof, that the issuer is Kuasa's registry, the credential status on-chain, the challenge
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    const body = await readJson(req, 64_000) as { presentation?: unknown; challenge: string } | null;
    try {
      if (!body?.presentation) throw new Error('send { presentation, challenge }');
      res.end(JSON.stringify(await verifyInsured(body.presentation, body.challenge)));
    } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ valid: false, error: (e as Error).message.slice(0, 300) })); }
    return;
  }
  if (req.method === 'GET' && req.url === '/reinsurance') {
    // public, read-only: the quota-share treaty between the two insurers, what it owes to date, its settlements
    const { rec: _rec, ...st } = reinsuranceStatement();
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.end(JSON.stringify(st, (_k, v) => (typeof v === 'bigint' ? String(v) : v), 2));
    return;
  }
  if (req.method === 'GET' && (req.url === '/' || req.url === '')) {
    // this host is the API; a person who opens it lands on the site
    res.statusCode = 302; res.setHeader('location', 'https://kuasa-explorer.vercel.app/'); res.end(); return;
  }
  if (req.method === 'GET' && req.url === '/status') {
    const eudemo = await agentBalance().catch(() => null);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ running, runsLeftToday: Math.max(0, DAILY - (day === new Date().toISOString().slice(0, 10) ? today : 0)), agentEUDemo: eudemo }));
    return;
  }
  if (req.url === '/mcp') {
    if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('allow', 'POST'); res.end('stateless MCP: POST only'); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) { res.statusCode = 413; res.end('too large'); return; } chunks.push(c as Buffer); }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.statusCode = 400; res.end('bad json'); return; }
    mcpAt = Date.now();
    await serveHttp(bobAgent, spend, req, res, body).catch((e) => { if (!res.headersSent) { res.statusCode = 500; res.end((e as Error).message); } });
    return;
  }
  if (req.method !== 'POST' || req.url !== '/try') { res.statusCode = 404; res.end('not found'); return; }
  const ip = clientIp(req);
  const now = Date.now();
  const d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; today = 0; }
  const wait = running ? 'a run is in progress, try again in a few minutes'
    : now - (lastByIp.get(ip) ?? 0) < 15 * 60_000 ? 'one run per 15 minutes from the same address'
    : today >= DAILY ? "today's live runs are used up (each one spends testnet EUDemo). The same flow, recorded on-chain: https://kuasa-explorer.vercel.app/evidence.html" : '';
  if (wait) { res.statusCode = 429; res.end(wait); return; }
  running = true; lastByIp.set(ip, now); today++;
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  try { await runTry((line) => res.write(`${line}\n`)); }
  catch (e) { res.write(`stopped: ${(e as Error).message}\n`); }
  finally { running = false; res.end(); }
})
// longer than Render's proxy idle time, and than this process's own slow calls back to itself (issuance waits for finality)
.listen(PUBLIC_PORT, () => console.log(`[render] public on :${PUBLIC_PORT}`))
.keepAliveTimeout = 120_000;

// ponytail: the free tier sleeps after 15 idle minutes and GitHub's */10 keep-alive cron in practice fires every
// few hours, so while judging runs the service pings its own public URL (through Render's edge, which counts as
// inbound traffic). Only inside a window that ends with December: 744 hours, inside the workspace's 750 free
// instance hours a month (this is its only service). In January it sleeps again and wakes on the first visit.
// KUASA_SELF_PING=0 turns it off; KUASA_AWAKE_FROM / KUASA_AWAKE_UNTIL move the window.
const awakeFrom = Date.parse(process.env.KUASA_AWAKE_FROM ?? '2026-12-05T00:00:00Z');
const awakeUntil = Date.parse(process.env.KUASA_AWAKE_UNTIL ?? '2026-12-31T23:59:00Z');
if (process.env.KUASA_SELF_PING !== '0' && PUBLIC_ORIGIN.startsWith('https://')) {
  setInterval(() => {
    const now = Date.now();
    if (now >= awakeFrom && now < awakeUntil) void fetch(`${PUBLIC_ORIGIN}/health`, { signal: AbortSignal.timeout(30_000) }).catch(() => {});
  }, 9 * 60_000).unref();
}
