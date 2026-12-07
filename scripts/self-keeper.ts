/**
 * Self-keeper: a policyholder files its own duplicate-payment claims, with no Kuasa server in the loop.
 * It reads the chain only: the receipts shops record on kuasa-registry, and the policies on every insurer's cover
 * contract (from kuasa-market). When two receipts on its mandate match the AM10 rule (same shop, same amount,
 * different payments, within 10 minutes: the rule the assessor applies), it files the claim itself with
 * fileClaim, paying its own fee. Then it hands the receipts and evidence to that insurer (POST /claims/:id/evidence);
 * if the insurer is down, the claim stays filed on-chain and the next run hands them in again.
 *
 * Usage: KUASA_SELF_ADDRESS=<agent payer or policy holder> KUASA_SELF_KEY=<its key> tsx self-keeper.ts
 *          [--blocks 1800] [--insurer https://kuasa-live.onrender.com] [--dry]
 * ponytail: scans the last --blocks finalized blocks (1800 ~ an hour); run it from cron at least that often.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { connect, finalizedHeight, KuasaCover, registryReceiptsAt, wallet } from '@kuasa/chain';
import { canonicalJson, type ClaimEvidence, decodeMarketInsurers, encodeFileClaim, evidenceHash, sha256Hex } from '@kuasa/core';
import { findDuplicates } from '@kuasa/cover';
import { makePayerProof } from '@kuasa/merchant';

const arg = (n: string) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; };
const dry = process.argv.includes('--dry');
const address = process.env.KUASA_SELF_ADDRESS, key = process.env.KUASA_SELF_KEY;
if (!address || !key) throw new Error('set KUASA_SELF_ADDRESS and KUASA_SELF_KEY (the agent payer or the policy holder)');
const me = wallet(address, key);
const INSURER = (arg('--insurer') ?? 'https://kuasa-live.onrender.com').replace(/\/$/, '');
const MARKET = BigInt(arg('--market') ?? process.env.KUASA_MARKET ?? '13253');
const REGISTRY = BigInt(arg('--registry') ?? process.env.KUASA_REGISTRY ?? '13065');
const BLOCKS = BigInt(arg('--blocks') ?? '1800');
const PENDING = new URL(`./.self-keeper-${address.slice(0, 8)}.json`, import.meta.url); // claims filed, evidence not yet handed in
type Pending = { cover: string; claimId: string; receiptTxs: string[]; evidence: ClaimEvidence };
const pending: Pending[] = existsSync(PENDING) ? JSON.parse(readFileSync(PENDING, 'utf8')) : [];
const save = () => writeFileSync(PENDING, JSON.stringify(pending, null, 2));

const grpc = connect();
const iv = await grpc.invokeContract({ contract: sdk.ContractAddress.create(MARKET, 0n), method: sdk.ReceiveName.fromString('kuasa_market.insurers'), parameter: sdk.Parameter.empty() });
if (iv.tag !== 'success' || !iv.returnValue) throw new Error('kuasa-market insurers view failed');
const covers = decodeMarketInsurers(new Uint8Array(sdk.ReturnValue.toBuffer(iv.returnValue))).map((i) => ({ name: i.name, cover: new KuasaCover(grpc, i.cover) }));

// my active policies, on every insurer of the market
const WATCH = process.argv.includes('--watch'); // keep reading new blocks (every 2 s) instead of one pass
type Mine = { name: string; cover: KuasaCover; policyId: bigint; owner: string; mandateId: string };
let mine: Mine[] = [];
async function policies() {
  const now = BigInt(Date.now()), found: Mine[] = [];
  for (const { name, cover } of covers) {
    for (let id = 0n; ; id++) {
      const p = await cover.policy(id);
      if (!p) break;
      if ((p.agentPayer === address || p.holder === address) && p.status === 'Active' && p.validUntilMs > now) found.push({ name, cover, policyId: id, owner: p.mandate.owner, mandateId: p.mandate.id });
    }
  }
  mine = found;
}
await policies();
console.log(`self-keeper ${address}: ${mine.length} active polic${mine.length === 1 ? 'y' : 'ies'}${dry ? ' (dry run)' : ''}${WATCH ? ', watching new blocks' : ''}`);

// ponytail: 4 blocks at a time with backoff on 429 (the public node throttles); a private node could take more
const at = async (h: bigint): Promise<Awaited<ReturnType<typeof registryReceiptsAt>>> => {
  for (let i = 0; ; i++) {
    try { return await registryReceiptsAt(grpc, h, REGISTRY); } catch (e) { if (i >= 6) throw e; await new Promise((r) => setTimeout(r, 1_000 * 2 ** i)); }
  }
};
const receipts: Awaited<ReturnType<typeof registryReceiptsAt>> = [];
async function scan(from: bigint, to: bigint) {
  for (let h = from; h <= to; h += 4n) {
    const batch = await Promise.all(Array.from({ length: Number(to - h + 1n < 4n ? to - h + 1n : 4n) }, (_, i) => at(h + BigInt(i))));
    for (const r of batch.flat()) if (mine.some((m) => m.owner === r.owner && m.mandateId === r.mandateId)) receipts.push(r);
  }
}

const tried = new Set<string>();
async function fileFound() {
  for (const d of findDuplicates(receipts)) {
    const key = d.orders.join('+');
    if (tried.has(key)) continue;
    tried.add(key);
    const m = mine.find((x) => x.owner === d.owner && x.mandateId === d.mandateId)!;
    const evidence: ClaimEvidence = { v: 2, reason: 'AM10', paymentTxs: [...d.paymentTxs], note: 'detected on-chain and filed by the policyholder (self-keeper)' };
    const p = { policyId: m.policyId, kind: 'AgentMistake' as const, amount: d.amount, evidence: await evidenceHash(evidence), orders: [...d.orders] };
    // a dry run first: an order already claimed (by the insurer or an earlier run) is refused by the contract, for free
    const probe = await grpc.invokeContract({ contract: m.cover.address, invoker: me.address, method: sdk.ReceiveName.fromString('kuasa_cover.fileClaim'), parameter: sdk.Parameter.fromBuffer(encodeFileClaim(p).slice().buffer as ArrayBuffer), energy: sdk.Energy.create(60_000) });
    if (probe.tag !== 'success') { console.log(`  ${m.name} policy ${m.policyId}: duplicate ${d.paymentTxs.map((t) => t.slice(0, 8)).join(' + ')} already claimed`); continue; }
    if (dry) { console.log(`  would file: ${m.name} policy ${m.policyId}, ${Number(d.amount) / 1e6} EUDemo, payments ${d.paymentTxs.join(', ')}`); continue; }
    const r = await m.cover.fileClaim(p, me);
    const claimId = KuasaCover.idFromEvents(r.summary, m.cover.address.index);
    console.log(`  ${new Date().toISOString()} filed claim ${claimId} on ${m.name} (policy ${m.policyId}): ${r.hash}`);
    if (claimId !== null) { pending.push({ cover: String(m.cover.address.index), claimId: String(claimId), receiptTxs: [...d.receiptTxs], evidence }); save(); }
  }
}

// hand in the evidence of every claim still waiting for it (this run's and earlier ones')
async function handIn() {
  for (const x of [...pending]) {
    if (dry) { console.log(`  would hand in evidence for claim ${x.claimId}`); continue; }
    const action = `POST /claims/${x.cover}/${x.claimId}/evidence#${await sha256Hex(canonicalJson({ receiptTxs: x.receiptTxs, evidence: x.evidence }))}`;
    const headers = { 'content-type': 'application/json', ...(await makePayerProof(address!, me.signer, INSURER, Date.now(), action)) };
    const res = await fetch(`${INSURER}/claims/${x.claimId}/evidence`, { method: 'POST', headers, body: JSON.stringify({ cover: x.cover, receiptTxs: x.receiptTxs, evidence: x.evidence }), signal: AbortSignal.timeout(120_000) }).catch(() => null);
    const body = res ? await res.text() : 'no answer';
    console.log(`  claim ${x.claimId} evidence: HTTP ${res?.status ?? '-'} ${body.slice(0, 300)}`);
    // assessed, or no longer waiting for it: done; anything else (insurer down, 5xx) is retried next run
    if (res && (res.ok || res.status === 409 || res.status === 404)) { pending.splice(pending.indexOf(x), 1); save(); }
  }
}

let top = await finalizedHeight(grpc);
await scan(top - BLOCKS, top);
await fileFound();
await handIn();
for (let n = 0; WATCH; n++) {
  await new Promise((r) => setTimeout(r, 2_000));
  if (n % 15 === 14) await policies().catch(() => {}); // a policy bought meanwhile (every 30 s)
  const h = await finalizedHeight(grpc).catch(() => top);
  if (h > top) { await scan(top + 1n, h).catch((e) => console.log('  scan:', (e as Error).message)); top = h; await fileFound(); }
  if (pending.length) await handIn();
}
process.exit(0);
