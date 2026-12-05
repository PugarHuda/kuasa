/**
 * Pins what Kuasa Cover publishes as its terms of business on its own CIS-8004 entry: the sha256 of the
 * coverholder authorities it granted (packages/insurer/coverholders.json) and of its products
 * (packages/insurer/products.json), keys kuasa:coverholders and kuasa:products. GET /coverholders and GET /products
 * serve the same digest and whether it matches, so anyone can check the terms served are the terms pinned.
 *   tsx pin-terms.ts
 */
import { readFileSync } from 'node:fs';
import { cis8004GetMetadata, cis8004SetMetadata, connect, wallet } from '@kuasa/chain';
import { termsDigest } from '../packages/insurer/src/coverholder.js';
import { loadProfile } from './lib/identity.js';

const state = JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { insurerAgent: string; market?: { agent?: string }[] };
const grpc = connect();
// both insurers serve the same files (each grants only its own coverholders): each pins them on its own entry
for (const [profile, token] of [['insurer', state.insurerAgent], ['insurer2', state.market?.[0]?.agent]] as const) {
  if (!token) continue;
  const a = loadProfile(profile).accounts.find((x) => x.credNumber === 0)!;
  for (const [key, file] of [['kuasa:coverholders', 'coverholders.json'], ['kuasa:products', 'products.json']]) {
    const digest = termsDigest(readFileSync(new URL(`../packages/insurer/${file}`, import.meta.url), 'utf8'));
    if ((await cis8004GetMetadata(grpc, token, key)) === digest) { console.log(profile, key, 'already pinned', digest); continue; }
    const r = await cis8004SetMetadata(grpc, token, key, digest, wallet(a.address, a.key));
    console.log(profile, key, digest, `https://ccdexplorer.io/testnet/transaction/${r.hash}`);
  }
}
process.exit(0);
