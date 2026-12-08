/**
 * The capital providers' vote on a claim the escalation game could not end (kuasa-cover v7, docs/V7.md), for any
 * provider with its own key. The proof that weighs the vote comes from the insurer's GET /reserves/<account>; the
 * contract checks it against the root it snapshotted when the vote opened.
 *   tsx vote.ts start   <claim>                      anyone: opens the vote (needs three rounds of objections)
 *   tsx vote.ts commit  <claim> approve|reject       seals the vote; prints the salt and keeps it in .kuasa/votes.json
 *   tsx vote.ts reveal  <claim>                      after the commit phase: reveals with the inclusion proof
 *   tsx vote.ts resolve <claim>                      anyone, after the reveal phase
 *   tsx vote.ts show    <claim>
 * Key: KUASA_VOTER_KEY (hex) and KUASA_VOTER (account), or --profile <name> --cred <n> for a .kuasa profile.
 * Book: --cover <index> (default: the live Kuasa Cover book). API: KUASA_API (default the hosted insurer).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { bigintJson, connect, KuasaCover, wallet } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const [cmd, claimArg, choice] = process.argv.slice(2);
if (!cmd || !claimArg) { console.error('usage: tsx vote.ts start|commit|reveal|resolve|show <claim> [approve|reject]'); process.exit(1); }
const API = process.env.KUASA_API ?? 'https://kuasa-live.onrender.com';
const state = JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { cover: string };
const book = new KuasaCover(connect(), BigInt(arg('--cover') ?? state.cover));
const claim = BigInt(claimArg);
const voter = process.env.KUASA_VOTER_KEY && process.env.KUASA_VOTER ? wallet(process.env.KUASA_VOTER, process.env.KUASA_VOTER_KEY) : acct(arg('--profile') ?? 'investor', Number(arg('--cred') ?? 0));
const me = voter.address.address;
const VOTES = new URL('../.kuasa/votes.json', import.meta.url);
const votes = (existsSync(VOTES) ? JSON.parse(readFileSync(VOTES, 'utf8')) : {}) as Record<string, { approve: boolean; salt: string }>;
const key = `${arg('--cover') ?? state.cover}:${claim}:${me}`;
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;

if (cmd === 'show') console.log(JSON.stringify({ claim: await book.claim(claim), dispute: await book.dispute(claim), vote: await book.vote(claim) }, bigintJson, 2));
else if (cmd === 'start') console.log('vote opened', link((await book.startVote(claim, voter)).hash));
else if (cmd === 'commit') {
  if (choice !== 'approve' && choice !== 'reject') throw new Error('commit needs approve or reject');
  const salt = randomBytes(32).toString('hex');
  votes[key] = { approve: choice === 'approve', salt };
  writeFileSync(VOTES, JSON.stringify(votes, null, 2)); // kept before sending: a lost salt is a vote that cannot be revealed
  console.log(`sealed ${choice} (salt ${salt}, kept in .kuasa/votes.json)`, link((await book.commitVote(claim, KuasaCover.voteCommitment(choice === 'approve', salt, me), voter)).hash));
} else if (cmd === 'reveal') {
  const v = votes[key];
  if (!v) throw new Error('no sealed vote of this account on this claim in .kuasa/votes.json');
  const snap = await book.vote(claim);
  if (!snap) throw new Error('no vote on this claim');
  // the proof against the root the vote snapshotted, not today's ledger
  const p = await (await fetch(`${API}/reserves/${me}?root=${snap.root}`)).json() as { root: { hash: string }; proof?: { leaf: { balance: string }; path: { hash: string; sum: string; left: boolean }[] }; error?: string };
  if (!p.proof) throw new Error(`no inclusion proof against the vote's root: ${p.error}`);
  console.log(`revealed ${v.approve ? 'approve' : 'reject'} with ${Number(p.proof.leaf.balance) / 1e6} EUDemo of capital`, link((await book.revealVote({ claimId: claim, approve: v.approve, saltHex: v.salt, balance: BigInt(p.proof.leaf.balance), path: p.proof.path }, voter)).hash));
} else if (cmd === 'resolve') console.log('resolved', link((await book.resolveVote(claim, voter)).hash), JSON.stringify(await book.vote(claim), bigintJson));
else throw new Error(`unknown command ${cmd}`);
process.exit(0);
