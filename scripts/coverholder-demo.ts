/**
 * Delegated authority, live on the hosted Kuasa Cover: a coverholder (a demo marketplace checkout, its key held by
 * the Kuasa team) binds cover for a merchant's order at its own signed price. The insurer honours it inside the
 * authority it granted (GET /coverholders) and refuses it outside: under the premium floor, above the largest order,
 * a forged signature, a second use. No money moves: this is the quote a merchant would then pay over x402.
 *   tsx coverholder-demo.ts
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { makePayerProof } from '@kuasa/merchant';
import { acct } from './lib/mandate.js';

const BASE = (process.env.KUASA_PUBLIC_ORIGIN ?? 'https://kuasa-live.onrender.com').replace(/\/$/, '');
const KEY = createPrivateKey(readFileSync(new URL('../.kuasa/coverholder-demo-key.pem', import.meta.url)));
const merchant = acct('merchant', 0);
const MANDATE = 'http://localhost:4021/kuasa/mandate/bob.json'; // Bob's agent, as the hosted shop serves its mandate
const order = createHash('sha256').update(`coverholder-demo:${Date.now()}`).digest('hex');
const AMOUNT = 24_000_000n;

const binding = (terms: Record<string, unknown>, key = KEY) => Buffer.from(JSON.stringify({ terms, signature: sign(null, Buffer.from(JSON.stringify(terms)), key).toString('hex') })).toString('base64url');
const terms = (premium: bigint, amount = AMOUNT) => ({ amount: String(amount), premium: String(premium), asset: 'EUDemo', paidBy: 'merchant', expires: Date.now() + 15 * 60_000, merchant: merchant.address.address, order, coverholder: 'demo-marketplace' });
const quote = async (b: string, amount = AMOUNT) => {
  const u = `${BASE}/cover/quote?sponsor=${merchant.address.address}&order=${order}&amount=${amount}`;
  const r = await fetch(u, { headers: { 'x-kuasa-mandate': MANDATE, 'x-kuasa-binding': b, ...(await makePayerProof(merchant.address.address, merchant.signer, BASE)) }, signal: AbortSignal.timeout(90_000) });
  return await r.json() as { premium?: string; quoteId?: string; refused?: string; factors?: { name: string; multiplier: number }[] };
};
const show = (q: Awaited<ReturnType<typeof quote>>) => q.refused ? `refused: ${q.refused}` : `quote ${q.quoteId?.slice(0, 12)}…, premium ${Number(q.premium) / 1e6} EUDemo [${q.factors?.map((f) => `${f.name} x${f.multiplier}`).join(', ')}]`;

console.log('1. the authority Kuasa Cover granted the coverholder (public)');
const ch = (await (await fetch(`${BASE}/coverholders`)).json() as { coverholders: { name: string; maxOrder: string; aggregate: string; minRateBps: number; commissionBps: number; until: string; book: { bound: string } }[] }).coverholders[0];
console.log(`   ${ch.name}: orders up to ${Number(ch.maxOrder) / 1e6} EUDemo, ${Number(ch.aggregate) / 1e6} EUDemo in all, premium at least ${ch.minRateBps / 100}% of the order, ${ch.commissionBps / 100}% commission, until ${ch.until.slice(0, 10)}; bound so far ${Number(ch.book.bound) / 1e6}`);
console.log(`2. its checkout sells cover for a ${Number(AMOUNT) / 1e6} EUDemo order at its own price, 0.3 EUDemo, signed with its key`);
const good = binding(terms(300_000n));
console.log('  ', show(await quote(good)));
console.log('3. outside its authority the insurer refuses');
console.log('   premium under the floor (0.1):', show(await quote(binding(terms(100_000n)))));
console.log('   order above its largest (60 EUDemo):', show(await quote(binding(terms(900_000n, 60_000_000n)), 60_000_000n)));
console.log('   signed with another key:', show(await quote(binding(terms(300_000n), generateKeyPairSync('ed25519').privateKey))));
console.log('   the same binding a second time:', show(await quote(good)));
const after = (await (await fetch(`${BASE}/coverholders`)).json() as { coverholders: { book: { bound: string } }[] }).coverholders[0].book;
console.log(`4. its book now: ${Number(after.bound) / 1e6} EUDemo bound (the open quote counts until it is paid or expires)`);
