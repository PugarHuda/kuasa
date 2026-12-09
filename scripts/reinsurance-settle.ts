/**
 * Settles the quota-share treaty between Kuasa Cover (cedent, insurer#0) and Kuasa Re (insurer2#0):
 * computes what it owes to date from Kuasa Cover's book (.kuasa/insurer-state.json), less what earlier
 * settlements moved, and pays the difference as one EUDemo transfer, memo "kuasa reinsurance:qs20".
 * Each settlement goes to .kuasa/reinsurance.json, which both insurers book into their capital ledgers.
 * Runs daily in the Render process (render.ts); by hand: tsx reinsurance-settle.ts [--dry]
 * ponytail: the record is written once the transfer is submitted and dropped if it is not finalized;
 * a crash between submit and that write can pay twice (the next run would then settle it back).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as sdk from '@concordium/web-sdk';
import { connect } from '@kuasa/chain';
import { bordereau, TREATY, type Settlement } from '../packages/insurer/src/reinsurance.ts';
import { loadProfile } from './lib/identity.js';

const ROOT = new URL('../.kuasa/', import.meta.url);
const FILE = new URL('reinsurance.json', ROOT);
const MIN = 10_000n; // 0.01 EUDemo: smaller balances wait for the next run
const fromSnapshot = (s: string) => JSON.parse(s, (_k, x) => (x && typeof x === 'object' && typeof x.$big === 'string' && Object.keys(x).length === 1 ? BigInt(x.$big) : x));

type Book = Parameters<typeof bordereau>[0];
const V5 = 1n << 40n; // v5 policy n is n + V5 in the combined book
const V51 = 2n << 40n; // and v5.1 policy n is n + V51
const V6 = 3n << 40n; // and v6 policy n is n + V6
const shift = (b: Book, by = V5, tag = 'v5'): Book => ({
  policies: b.policies.map((p) => ({ ...p, policyId: BigInt(p.policyId) + by })),
  payouts: b.payouts.map((p) => ({ ...p, claimId: `${tag}:${p.claimId}` })),
  claims: b.claims.map((c) => ({ ...c, claimId: `${tag}:${c.claimId}`, policyId: BigInt(c.policyId) + by })),
  refunds: (b.refunds ?? []).map((r) => ({ ...r, policyId: BigInt(r.policyId) + by })),
});
const merge = (a: Book, b: Book): Book => ({ policies: [...a.policies, ...b.policies], payouts: [...a.payouts, ...b.payouts], claims: [...a.claims, ...b.claims], refunds: [...(a.refunds ?? []), ...(b.refunds ?? [])] });

/** The treaty, what it owes to date, and every settlement so far (public: GET /reinsurance). */
export function reinsuranceStatement() {
  // after the move to kuasa-cover v5 the v3 book is archived (insurer-state.v3.json) and the live book starts
  // again at policy 0: both count, the v5 book shifted past every v3 id so it is all inside the treaty
  const read = (f: string) => fromSnapshot(readFileSync(new URL(f, ROOT), 'utf8'));
  // every move to a new contract archives the books (render.ts): v3, v5, v5.1, v6, v7, v8, v8.1, then the live one.
  // Each later book is shifted past the ids before it (k << 40), so every book counts under the treaty and no
  // policy id collides. (Before 9 Dec this read only up to v5.1, so v6 to v8.1 were left out of the treaty.)
  const ARCHIVES = ['v3', 'v5', 'v51', 'v6', 'v7', 'v8', 'v81'];
  const files = [...ARCHIVES.map((v) => `insurer-state.${v}.json`).filter((f) => existsSync(new URL(f, ROOT))), 'insurer-state.json'];
  const book = files.map((f, k) => (k === 0 ? read(f) : shift(read(f), BigInt(k) << 40n, f === 'insurer-state.json' ? 'live' : f.slice('insurer-state.'.length, -'.json'.length)))).reduce(merge);
  const rec = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as { settlements: Settlement[] }) : { settlements: [] };
  return { treaty: TREATY, ...bordereau(book, rec.settlements.filter((s) => s.treaty === TREATY.id).map((s) => ({ net: BigInt(s.net) }))), settlements: rec.settlements, rec };
}

export async function settleReinsurance(log: (s: string) => void = console.log, dry = false) {
  const { rec, ...b } = reinsuranceStatement();
  const eur = (v: bigint) => (Number(v) / 1e6).toFixed(2);
  log(`[reinsurance ${TREATY.id}] treaty premium ${eur(b.premium)}, ceded ${eur(b.cededPremium)} less commission ${eur(b.commission)}, recoveries on ${eur(b.paid)} paid: ${eur(b.recoveries)}; due ${eur(b.due)} EUDemo`);
  if ((b.due < 0n ? -b.due : b.due) < MIN || dry) return null;
  const cedent = loadProfile('insurer').accounts.find((a) => a.credNumber === 0)!;
  const reinsurer = loadProfile('insurer2').accounts.find((a) => a.credNumber === 0)!;
  const [from, to] = b.due > 0n ? [cedent, reinsurer] : [reinsurer, cedent];
  const amount = b.due > 0n ? b.due : -b.due;
  const grpc = connect();
  const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
  const h = await sdk.Token.transfer(token, sdk.AccountAddress.fromBase58(from.address), { recipient: sdk.AccountAddress.fromBase58(to.address), amount: sdk.TokenAmount.create(amount, 6), memo: sdk.CborMemo.fromString(`kuasa reinsurance:${TREATY.id}`) }, sdk.buildBasicAccountSigner(from.key), undefined, { autoScale: false, validate: true });
  const tx = sdk.TransactionHash.toHexString(h);
  const s: Settlement = { at: new Date().toISOString(), treaty: TREATY.id, net: String(b.due), from: from.address, to: to.address, tx };
  rec.settlements.push(s);
  writeFileSync(FILE, JSON.stringify(rec, null, 2));
  const out = await grpc.waitForTransactionFinalization(h);
  if (out.summary.type !== 'accountTransaction' || out.summary.transactionType === 'failed') {
    rec.settlements = rec.settlements.filter((x) => x.tx !== tx);
    writeFileSync(FILE, JSON.stringify(rec, null, 2));
    throw new Error(`settlement ${tx} was not applied`);
  }
  log(`[reinsurance ${TREATY.id}] ${b.due > 0n ? 'Kuasa Cover paid Kuasa Re' : 'Kuasa Re paid Kuasa Cover'} ${eur(amount)} EUDemo: https://ccdexplorer.io/testnet/transaction/${tx}`);
  return s;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await settleReinsurance(console.log, process.argv.includes('--dry'));
  process.exit(0);
}
