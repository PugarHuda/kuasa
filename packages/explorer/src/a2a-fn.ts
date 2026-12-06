/**
 * Public, read-only A2A endpoint of the Kuasa Cover insurer (Vercel function at /a2a). No keys:
 * every skill recomputes its answer from Concordium testnet. Quotes and purchases need the insurer
 * service itself (payer proof + x402 checkout), so `quote` is not served here.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleA2a } from '../../insurer/src/a2a.js';
import { solvency } from '@kuasa/cover';
import { certificateHeld, CERTIFICATES, coverOf, eudemoOf, marketInsurers, riskOf, scan, solvencyNow } from './chain.js';
import { feedbackFor } from './erc8004.js';
import { verifyEvmAgent } from './evm.js';

// ponytail: a warm function instance reuses its last full book scan for a minute. The public node throttles this
// host's IP (RESOURCE_EXHAUSTED), and a scan is many reads, so on a failure the last good scan (at most 30 minutes
// old) is served with its asOf time instead of an error. A shared cache (KV) if instances churn too much.
let lastScan: { at: number; s: Awaited<ReturnType<typeof scan>> } | null = null;
async function scanCached() {
  if (lastScan && Date.now() - lastScan.at < 60_000) return lastScan;
  try { lastScan = { at: Date.now(), s: await scan() }; } catch (e) { if (!lastScan || Date.now() - lastScan.at > 30 * 60_000) throw e; }
  return lastScan;
}

/**
 * The market in one call: every insurer on the open registry (kuasa-market <13253,0>) with its bond,
 * price and URL, and its pool, live limits and free capacity recomputed from its own book.
 */
async function market() {
  const [listed, { s: { books }, at }] = await Promise.all([marketInsurers(), scanCached()]);
  const out = [];
  for (const i of listed) {
    const book = books.find((b) => b.cover === i.cover);
    const pool = await eudemoOf(i.pool).catch(() => 0n);
    const s = book ? solvency({ pool, now: Date.now(), policies: book.policies, claims: book.claims.map((c) => ({ status: c.status.tag })) }) : null;
    out.push({ name: i.name, pool: i.pool, cover: `<${i.cover},0>`, url: i.url, priceMultiplier: i.priceBps / 10_000, bondMicroCcd: String(i.bond), leaving: i.exitAt !== null,
      poolBalance: String(pool), liveLimits: s ? String(s.exposure) : null, freeCapacity: s ? String(s.pool > s.exposure ? s.pool - s.exposure : 0n) : null });
  }
  return { registry: '<13253,0>', asOf: new Date(at).toISOString(), insurers: out, note: 'free capacity counts this book only; an insurer may back other books from the same pool' };
}

const skills = {
  market: () => market(),
  solvency: async () => { const c = await scanCached(); return { scope: 'the whole market: every book of both insurers (Kuasa Cover and Kuasa Re, current and archived contracts) against both pools; one insurer alone: GET https://kuasa-live.onrender.com/solvency (?insurer=re)', ...(await solvencyNow(c.s)), asOf: new Date(c.at).toISOString() }; },
  risk: async (d: Record<string, unknown>) => riskOf(String(d.payer ?? '')),
  // Cross-chain: an agent on an EVM chain proves its Ethereum key; we answer with its Concordium badge and cover.
  'verify-evm-agent': async (d: Record<string, unknown>) => verifyEvmAgent(d),
  // Portable reputation: this agent's claim outcomes as ERC-8004 Reputation Registry feedback entries.
  'erc8004-feedback': async (d: Record<string, unknown>) => ({ payer: String(d.payer ?? ''), standard: 'ERC-8004 reputation feedback (score 0-100, tag1, tag2, evidence pointer)', feedback: feedbackFor(String(d.payer ?? ''), (await scanCached()).s.books) }),
  'cover-status': async (d: Record<string, unknown>) => ({ onChain: await coverOf(String(d.payer ?? '')) }),
  // The standard check any merchant can repeat itself: does this account hold the CIS-2 certificate of this policy?
  certificate: async (d: Record<string, unknown>) => certificateHeld(String(d.payer ?? ''), BigInt(String(d.policy ?? '0')), CERTIFICATES[String(d.cover ?? '13249')] ?? 13251n),
  quote: async () => { throw new Error('quotes need the insurer service (payer proof, then x402 checkout); see github.com/PugarHuda/kuasa/blob/main/docs/INTEGRATIONS.md'); },
};

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type');
  res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
};

export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  if (req.method === 'OPTIONS') return send(res, 204, null);
  if (req.method !== 'POST') return send(res, 200, { agent: 'Kuasa Cover insurer', protocol: 'A2A JSON-RPC message/send', skills: Object.keys(skills), card: 'https://pugarhuda.github.io/kuasa/agents/insurer.json' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = undefined; } }
  send(res, 200, await handleA2a(body, skills));
}
