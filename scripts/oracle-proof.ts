/**
 * The settlement oracle on the production book (kuasa-cover v7 <13305,0>), with a real settle failure:
 *   1. the insurer issues Alice's agent a policy on the v7 book (premium paid to the pool)
 *   2. the agent signs an x402 payment to the shop; a facilitator broadcasts it but gives up waiting for
 *      finalization at once, so it answers `finalization_failed` (the 6 December failure, on purpose): the seller
 *      would never serve, yet the payment finalizes on-chain
 *   3. the same SettlementOracle the hosted shop runs sees the failure, checks the chain, publishes its attestation
 *      (docs/oracle/<sha256>.json, pushed to the repository: content-addressed) and files fileOracle with its own key
 *   4. the hosted insurer adopts the claim (payment, seller, attestation hash), and after the window finalizes and
 *      pays it; this script waits for the payout and prints every transaction
 * Writes scripts/lib/oracle-proof.json. Usage: tsx oracle-proof.ts (resumes from .kuasa/state.json oracleProof).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { CONCORDIUM_TESTNET_CAIP2, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme as ClientScheme } from '@x402/concordium/exact/client';
import { ExactConcordiumScheme as FacilitatorScheme } from '@x402/concordium/exact/facilitator';
import { bigintJson, connect, KuasaCover, paymentOf, TESTNET } from '@kuasa/chain';
import { SettlementOracle } from '@kuasa/merchant';
import { acct } from './lib/mandate.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const op = (st.oracleProof ??= {}) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const BOOK = String(st.cover);
const book = new KuasaCover(grpc, BigInt(BOOK));
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const step = (n: string, what: string, hash?: string) => { console.log(`${n} ${what}${hash ? `\n   ${link(hash)}` : ''}`); if (hash) (op.txs ??= {})[n] = hash; save(); };
const keyOf = (name: string, n: number) => (JSON.parse(readFileSync(new URL(`../.kuasa/accounts/${name}.json`, import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === n)!.key;
const owner = acct('alice', 0), agent = acct('alice', 1), shop = acct('merchant', 0), sponsor = acct('merchant', 1), operator = acct('insurer', 1), pool = acct('insurer', 0), oracle = acct('carol', 0);
const preview = JSON.parse(readFileSync(new URL('./lib/v7-preview.json', import.meta.url), 'utf8')) as { mandateId: string };
const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));

// 1. a policy on the production v7 book
if (op.policy === undefined) {
  const h = await sdk.Token.transfer(token, pool.address, { recipient: pool.address, amount: sdk.TokenAmount.create(0n, 6) }, sdk.buildBasicAccountSigner(keyOf('insurer', 0)), undefined, { autoScale: false, validate: false }).catch(() => null);
  void h;
  const premium = await sdk.Token.transfer(token, agent.address, { recipient: pool.address, amount: sdk.TokenAmount.create(100_000n, 6), memo: sdk.CborMemo.fromString('kuasa oracle proof premium') }, sdk.buildBasicAccountSigner(keyOf('alice', 1)), undefined, { autoScale: false, validate: true });
  await grpc.waitForTransactionFinalization(premium);
  const premiumTx = sdk.TransactionHash.toHexString(premium);
  step('1a', 'premium 0.1 EUDemo to the Kuasa Cover pool', premiumTx);
  const r = await book.issuePolicy({ holder: owner.address.address, agentPayer: agent.address.address, agentToken: 'ee04000000000000', mandate: { owner: owner.address.address, id: preview.mandateId }, kind: 'period', limit: 10_000_000n, deductible: 500_000n, premium: 100_000n, premiumTx, validUntilMs: BigInt(Date.now() + 86_400_000) }, operator);
  op.policy = String(KuasaCover.idFromEvents(r.summary, BigInt(BOOK)));
  step('1b', `policy ${op.policy} on kuasa-cover v7 <${BOOK},0>: 10 EUDemo for a day, 0.5 EUDemo deductible`, r.hash);
}

// 2. a real settle failure: broadcast, then no patience for finalization
const grpcCfg = { host: TESTNET.grpc.host, port: TESTNET.grpc.port, useTls: true };
const facilitator = new FacilitatorScheme({ signer: toConcordiumFacilitatorSigner(sponsor.address.address, keyOf('merchant', 1), grpcCfg), finalizationTimeoutMs: 1 } as never);
const req = { scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, asset: 'EUDemo', amount: '1500000', payTo: shop.address.address, maxTimeoutSeconds: 60, extra: { ...(facilitator.getExtra(CONCORDIUM_TESTNET_CAIP2) ?? {}) } };
const oracleQueue: any[] = op.queue ?? [];
const settlementOracle = new SettlementOracle({
  now: () => Date.now(),
  oracle: oracle.address.address,
  payment: (tx) => paymentOf(grpc, tx, 'EUDemo'),
  policyOf: async (payer) => { const v = await book.coverOf(payer); return v.policyId !== null && (await book.isOracle(oracle.address.address)) ? { book: BOOK, policyId: v.policyId } : null; },
  file: async (b, p) => { const r = await new KuasaCover(grpc, BigInt(b)).fileOracle(p, oracle); return { hash: r.hash, id: KuasaCover.idFromEvents(r.summary, BigInt(b)) }; },
  publish: (sha, text) => {
    const dir = new URL('../docs/oracle/', import.meta.url);
    mkdirSync(dir, { recursive: true });
    writeFileSync(new URL(`${sha}.json`, dir), text);
    const cwd = new URL('..', import.meta.url);
    execFileSync('git', ['add', `docs/oracle/${sha}.json`], { cwd });
    execFileSync('git', ['commit', '-q', '-m', `oracle: attestation ${sha.slice(0, 12)} (a payment final on-chain, settlement failed)\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`], { cwd });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd });
    op.attestation = sha; save();
  },
  save: (q) => { op.queue = q; save(); },
}, oracleQueue);
if (!op.paymentTx) {
  const client = new ClientScheme({ accountAddress: agent.address, signer: sdk.buildBasicAccountSigner(keyOf('alice', 1)) });
  const partial = await client.createPaymentPayload(2, req as never) as { payload: unknown };
  const payload = { x402Version: 2, accepted: req, payload: partial.payload, resource: { url: 'https://kuasa-live.onrender.com/shop/wine', description: 'oracle proof', mimeType: 'application/json' } };
  const v = await facilitator.verify(payload as never, req as never);
  if (!v.isValid) throw new Error(`verify: ${JSON.stringify(v)}`);
  const s = await facilitator.settle(payload as never, req as never) as { success: boolean; transaction: string; errorReason?: string; payer?: string };
  console.log('   settle answered:', JSON.stringify({ success: s.success, errorReason: s.errorReason }));
  if (s.success || !s.transaction) throw new Error('the settle did not fail after broadcasting; nothing to prove');
  op.paymentTx = s.transaction; op.settleError = s.errorReason; save();
  settlementOracle.onSettle(s, { payTo: req.payTo, amount: req.amount, asset: 'EUDemo' });
  step('2', `the agent's payment of 1.5 EUDemo was broadcast, and the facilitator answered "${String(s.errorReason).slice(0, 40)}"`, s.transaction);
}

// 3. the oracle, after its grace period
while (!op.queue?.[0]?.filed && !op.queue?.[0]?.done) {
  const wait = Number(op.queue[0].at) + 61_000 - Date.now();
  if (wait > 0) { console.log(`   the oracle waits ${Math.ceil(wait / 1000)} s (its grace period)`); await new Promise((r) => setTimeout(r, wait)); }
  await settlementOracle.sweep();
  if (!op.queue[0].filed && !op.queue[0].done) await new Promise((r) => setTimeout(r, 10_000));
}
if (op.queue[0].done) throw new Error(`the oracle did not file: ${op.queue[0].done}`);
if (!op.txs?.['3']) step('3', `the oracle (${oracle.address.address.slice(0, 8)}…) published attestation ${op.attestation?.slice(0, 12)}… and filed claim ${op.queue[0].claim} with fileOracle`, op.queue[0].filed);
const claimId = BigInt(String(op.queue[0].claim).split(':')[1]);

// 4. the hosted insurer adopts, finalizes and pays
for (let i = 0; i < 60; i++) {
  const c = await book.claim(claimId);
  if (c?.status.tag === 'Paid') {
    console.log('   claim now:', JSON.stringify(c, bigintJson));
    op.payoutTx = (c.status as { payoutTx: string }).payoutTx;
    step('4', `the insurer adopted it, finalizeParametric approved it after the window, and paid ${Number(c.payout) / 1e6} EUDemo to the agent`, op.payoutTx);
    break;
  }
  if (c?.status.tag === 'Rejected') throw new Error('the insurer vetoed it: see its /claims record');
  if (i % 6 === 0) console.log(`   claim ${claimId}: ${c?.status.tag}`);
  await new Promise((r) => setTimeout(r, 10_000));
}
writeFileSync(new URL('./lib/oracle-proof.json', import.meta.url), JSON.stringify({ book: `<${BOOK},0>`, policy: op.policy, payment: op.paymentTx, settleError: op.settleError, attestation: op.attestation, claim: String(claimId), txs: op.txs }, null, 2));
console.log('wrote scripts/lib/oracle-proof.json');
process.exit(0);
