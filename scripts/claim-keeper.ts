/**
 * A claim keeper for the live books (scripts/keeper.ts is the market keeper): anyone can run it with their own key and earn the keeper bounty. It walks every claim on
 * each insurer's book, and for a parametric claim (a duplicate, an oracle's, a wrong item) still assessed, it simulates
 * `finalizeParametric` first and sends it only when the contract would accept it (window over, no standing objection).
 * Nothing here needs Kuasa: the contract decides, the keeper only pushes the button.
 *   tsx claim-keeper.ts [--loop 60]      key: KUASA_KEEPER_KEY + KUASA_KEEPER (account), or --profile <name> --cred <n>
 */
import { existsSync, readFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { connect, KuasaCover, wallet } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { cover: '' }) as { cover: string; market?: { cover: string }[] };
const grpc = connect();
if (process.env.CI && !process.env.KUASA_KEEPER_KEY) { console.log('no KUASA_KEEPER_KEY secret set: nothing to do'); process.exit(0); }
const keeperAddr = process.env.KUASA_KEEPER ?? process.env.KUASA_KEEPER_ADDRESS;
const keeper = process.env.KUASA_KEEPER_KEY && keeperAddr ? wallet(keeperAddr, process.env.KUASA_KEEPER_KEY) : acct(arg('--profile') ?? 'investor', Number(arg('--cred') ?? 1));
const PARAMETRIC = new Set([
  Buffer.from('kuasa-cover-v6:parametric-AM10:1').toString('hex'),
  KuasaCover.ORACLE_REASON,
  KuasaCover.WRONG_ITEM_REASON,
]);
// KUASA_BOOKS (comma-separated indexes) where there is no .kuasa, e.g. in CI
const books = process.env.KUASA_BOOKS ? process.env.KUASA_BOOKS.split(',') : [st.cover, ...(st.market ?? []).map((m) => m.cover)];
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };

async function sweep() {
  for (const index of books) {
    const book = new KuasaCover(grpc, BigInt(index));
    for (let id = 0n; ; id++) {
      const c = await book.claim(id);
      if (!c) break;
      if (c.status.tag !== 'Assessed' || !c.status.ok || !PARAMETRIC.has(c.status.reason)) continue;
      const sim = await grpc.invokeContract({ contract: sdk.ContractAddress.create(BigInt(index), 0n), invoker: keeper.address, method: sdk.ReceiveName.fromString('kuasa_cover.finalizeParametric'), parameter: sdk.Parameter.fromBuffer(u64(id).buffer as ArrayBuffer) });
      if (sim.tag !== 'success') continue; // still inside its window, or held by an objection
      const r = await book.finalizeParametric(id, keeper);
      console.log(`<${index},0> claim ${id}: finalized by this keeper https://ccdexplorer.io/testnet/transaction/${r.hash}`);
    }
  }
}
const loop = Number(arg('--loop') ?? 0);
do { await sweep().catch((e) => console.error('[keeper]', (e as Error).message)); if (loop) await new Promise((r) => setTimeout(r, loop * 1000)); } while (loop);
process.exit(0);
