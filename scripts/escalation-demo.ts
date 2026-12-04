/**
 * kuasa-cover v5 escalating dispute, live and staged (like the slash demos): the parties are ours, the
 * contract's rules are real. Alice (the policy holder) claims a wrong item on her v5 policy; the shop's
 * recorder objects (1 CCD); Alice counters at twice the bond (2 CCD); the shop raises again (4 CCD); the
 * operator decides. The losing side's bonds go to the winners, pro rata (settle_bonds). No payout moves.
 *   tsx escalation-demo.ts [policyId=0] [reject|approve]
 */
import { readFileSync } from 'node:fs';
import { connect, KuasaCover } from '@kuasa/chain';
import { sha256Hex } from '@kuasa/core';
import { acct } from './lib/mandate.js';

const st = JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { cover: string };
const policyId = BigInt(process.argv[2] ?? 0);
const approve = process.argv[3] === 'approve';
const cover = new KuasaCover(connect(), BigInt(st.cover));
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const holder = acct('alice', 0), shop = acct('merchant', 1), operator = acct('insurer', 1);

// Alice's earlier wine order (24 EUDemo); the shop's signed delivery note says Rioja shipped
const order = '9bb4f27b8e908728e3a1e0a689a7bc0d521a6df67f96bf2a3c226a75da176f7b';
const evidence = await sha256Hex(`kuasa escalation demo (staged): WI10 claim on ${order}`);
const filed = await cover.fileClaim({ policyId, kind: 'WrongItem', amount: 2_000_000n, evidence, orders: [order] }, holder);
const claimId = KuasaCover.idFromEvents(filed.summary, BigInt(st.cover))!;
console.log(`claim ${claimId} filed by the holder`, link(filed.hash));
console.log('assessed ok (the claim stands until challenged)', link((await cover.assess(claimId, true, await sha256Hex('WI10: wrong item claimed; delivery note pending review'), operator)).hash));

const move = async (who: string, f: (bond: bigint) => Promise<{ hash: string }>) => {
  const bond = await cover.nextBond(claimId);
  const r = await f(bond);
  console.log(`${who} locks ${Number(bond) / 1e6} CCD`, link(r.hash), JSON.stringify(await cover.dispute(claimId), (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
};
await move('shop objects', (b) => cover.objectClaim(claimId, shop, b));
await move('holder counters', (b) => cover.counterObject(claimId, holder, b));
await move('shop raises', (b) => cover.objectClaim(claimId, shop, b));
const d = await cover.decide(claimId, approve, operator);
console.log(`decided: ${approve ? 'approved, the holder side takes the bonds' : 'rejected, the shop side takes the bonds'}`, link(d.hash));
process.exit(0);
