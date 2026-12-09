/**
 * Kuasa Cover insurer service (port 4023).
 *
 * - Prices cover from on-chain facts and sells it over x402 in EUDemo. The premium is a purchase
 *   under the agent's mandate (category "insurance"), so KuasaGuard checks it like any other.
 * - Issues policies on the kuasa-cover contract after settlement.
 * - Assesses claims against on-chain receipts; a human approves before any payout.
 *
 * DEMO: the operator and treasury keys come from .kuasa (testnet only). Signing endpoints are
 * localhost-only and require the console header.
 */
import { outsideAuthority, termsDigest, type Coverholder } from './coverholder.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, verify as verifySig } from 'node:crypto';
import * as sdk from '@concordium/web-sdk';
import express from 'express';
import { bazaarResourceServerExtension, declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { x402Facilitator } from '@x402/core/facilitator';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { CONCORDIUM_TESTNET_CAIP2, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme as FacilitatorScheme } from '@x402/concordium/exact/facilitator';
import { ExactConcordiumScheme as ServerScheme } from '@x402/concordium/exact/server';
import { capitalRequirement, experienceBps, solvency, stressTest, bookFactor, expenseLoad, type Book } from '@kuasa/cover';
import { createPublicClient, createWalletClient, http as evmHttp, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { handleA2a } from './a2a.js';
import { CapitalLedger, capitalClassOf, type RiskClass, sharesFor, unitPrice } from './capital.js';
import { inclusionProof, reservesRoot } from './reserves.js';
import { AuditLog, bigintJson, cis8004GetMetadata, cis8004SetMetadata, claimKey, COVER_V1, connect, finalizedHeight, isTransient, registryReceiptsAt, KuasaCover, KuasaRegistry, paymentOf, registerData, registryEventsOfTx, SETTLE_RETRY, submit, TESTNET, wallet, withRetry } from '@kuasa/chain';
import { canonicalJson, type ClaimEvidence, decodeMarketInsurers, evidenceHash, MandateSchema, mandateId, sha256Hex } from '@kuasa/core';
import { Cis8004Registry, KuasaGuard, MANDATE_HEADER, MandateProofIdentity, safeFetchText, verifyAp2Intent, verifyCartMandate, verifyDeliveryNote, verifyOracleReport, verifyPayerProof } from '@kuasa/merchant';
import { InsurerService, productsFor, type Product } from './service.js';
import type { Settlement } from './reinsurance.js';
import { checkSponsorable, jsonSafe, SponsorBudget } from './sponsor.js';
import { Transaction } from '@concordium/web-sdk/transactions';

const ROOT = new URL('../../../.kuasa/', import.meta.url);
const PRODUCTS_ALL = JSON.parse(readFileSync(new URL('../products.json', import.meta.url), 'utf8')) as Product[];
const PORT = Number(process.env.PORT ?? 4023);
const PUBLIC_URL = process.env.KUASA_INSURER_URL ?? `http://localhost:${PORT}`;
const SHOP_ORIGIN = process.env.KUASA_SHOP_URL ?? 'http://localhost:4021';
/** Signed requests may be addressed to this service locally or at its public URL (e.g. a tunnel). */
const AUDIENCES = [PUBLIC_URL, ...(process.env.KUASA_INSURER_PUBLIC_URL ? [process.env.KUASA_INSURER_PUBLIC_URL.replace(/\/$/, '')] : [])];
const ASSET = process.env.KUASA_ASSET ?? 'EUDemo';
const state = JSON.parse(readFileSync(new URL('state.json', ROOT), 'utf8')) as { registry: string; cover: string; coverV1?: string; coverV2?: string; coverV3?: string; coverV5?: string; coverV51?: string; coverV6?: string; coverV7?: string; coverV8?: string; coverV81?: string; registryV1?: string; insurerAgent?: string };
// Serve an older book (e.g. to decide a claim left on v2 after the switch to v3): KUASA_COVER_INDEX + KUASA_STATE_FILE.
const fileCover = state.cover; // the first insurer's book, whoever runs this process
if (process.env.KUASA_COVER_INDEX) state.cover = process.env.KUASA_COVER_INDEX;
/**
 * Market: another insurer runs this same service with its own profile (accounts/<profile>.json: #0 pool,
 * #1 operator), its own cover instance (KUASA_COVER_INDEX) and its own state and capital files. It reads
 * only its own book and does not write to the first insurer's CIS-8004 entry.
 */
const PROFILE = process.env.KUASA_PROFILE ?? 'insurer';
// this insurer's own appetite: the products it writes and its rates for them
const PRODUCTS = productsFor(PRODUCTS_ALL, PROFILE);
const marketRoot = state.insurerAgent; // the market directory (kuasa:market) lives on the first insurer's entry
/** Peers whose ERC-8004 ratings this insurer trusts: configured, never taken from an open registry alone. */
const TRUSTED_POOLS = (process.env.KUASA_TRUSTED_POOLS ?? [
  JSON.parse(readFileSync(new URL('accounts/insurer.json', ROOT), 'utf8')).accounts.find((a: { credNumber: number }) => a.credNumber === 0)?.address,
  ...((state as { market?: { treasury: string }[] }).market ?? []).map((m) => m.treasury),
].join(',')).split(',').map((x) => x.trim()).filter(Boolean);
if (PROFILE !== 'insurer') {
  state.coverV1 = undefined; state.coverV2 = undefined;
  // its own pre-v5 book, if it moved (migrate-v5.ts): read for history and live policies
  state.coverV3 = ((state as { market?: { cover: string; coverV3?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.coverV3;
  state.coverV5 = ((state as { market?: { cover: string; coverV5?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.coverV5;
  state.coverV51 = ((state as { market?: { cover: string; coverV51?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.coverV51;
  state.coverV6 = ((state as { market?: { cover: string; coverV6?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.coverV6;
  state.coverV7 = ((state as { market?: { cover: string; coverV7?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.coverV7;
  state.coverV8 = ((state as { market?: { cover: string; coverV8?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.coverV8;
  state.coverV81 = ((state as { market?: { cover: string; coverV81?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.coverV81;
  // its own CIS-8004 entry (owned by its pool): decisions and holds are published there (scripts/market-directory.ts)
  state.insurerAgent = ((state as { market?: { cover: string; agent?: string }[] }).market ?? []).find((m) => m.cover === process.env.KUASA_COVER_INDEX)?.agent;
}
const accounts = JSON.parse(readFileSync(new URL(`accounts/${PROFILE}.json`, ROOT), 'utf8')).accounts as { credNumber: number; address: string; key: string }[];
const treasuryAcc = accounts.find((a) => a.credNumber === 0)!;
const operatorAcc = accounts.find((a) => a.credNumber === 1)!;
const treasury = wallet(treasuryAcc.address, treasuryAcc.key);
const operator = wallet(operatorAcc.address, operatorAcc.key);
/** EUDemo out of the pool (claim payouts, refunds, capital withdrawals); returns the submitted hash. */
async function treasuryPay(to: string, amount: bigint, memo: string) {
  const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString(ASSET));
  const hash = await sdk.Token.transfer(token, treasury.address,
    { recipient: sdk.AccountAddress.fromBase58(to), amount: sdk.TokenAmount.create(amount, 6), memo: sdk.CborMemo.fromString(memo) },
    treasury.signer, undefined, { autoScale: false, validate: true });
  return sdk.TransactionHash.toHexString(hash);
}
/**
 * Portable reputation: an agent links its ERC-8004 identity on its own CIS-8004 entry (kuasa:erc8004 =
 * eip155:11155111:<IdentityRegistry>:<agentId>, written by the agent's owner). We read the feedback other
 * clients (other insurers) posted on Ethereum Sepolia, never our own (that is experience rating already).
 */
const ERC8004_IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
const ERC8004_REPUTATION = '0x8004B663056A597Dffe9eCcC1965A193B7388713';
const REPUTATION_ABI = [
  { type: 'function', name: 'getMetadata', stateMutability: 'view', inputs: [{ name: 'agentId', type: 'uint256' }, { name: 'metadataKey', type: 'string' }], outputs: [{ name: '', type: 'bytes' }] },
  { type: 'function', name: 'getSummary', stateMutability: 'view', inputs: [{ name: 'agentId', type: 'uint256' }, { name: 'clientAddresses', type: 'address[]' }, { name: 'tag1', type: 'string' }, { name: 'tag2', type: 'string' }], outputs: [{ name: 'count', type: 'uint64' }, { name: 'summaryValue', type: 'int128' }, { name: 'summaryValueDecimals', type: 'uint8' }] },
] as const;
const evm = createPublicClient({ chain: sepolia, transport: evmHttp(process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com') });
const ownEvmKey = new URL('eth-insurer.json', ROOT);
const ownEvm = PROFILE === 'insurer' && existsSync(ownEvmKey) ? privateKeyToAccount(JSON.parse(readFileSync(ownEvmKey, 'utf8')).privateKey).address.toLowerCase() : undefined;
const repCache = new Map<string, { at: number; v: { count: number; average: number } | null }>();
/** EVM addresses the market's insurers advertise (evm= in kuasa:insurer, written by each entry's owning pool). */
async function trustedRaters(): Promise<`0x${string}`[]> {
  const registryIndex = process.env.KUASA_MARKET ?? (state as { marketContract?: string }).marketContract;
  if (registryIndex) {
    // the open registry: every bonded insurer that is not leaving, with the EVM address it registered
    const r = await grpc.invokeContract({ contract: sdk.ContractAddress.create(BigInt(registryIndex), 0n), method: sdk.ReceiveName.fromString('kuasa_market.insurers'), parameter: sdk.Parameter.empty() });
    if (r.tag !== 'success' || !r.returnValue) return [];
    // joining the registry is open, so it is no trust anchor by itself: ratings count only from pools this
    // insurer accepts as peers (KUASA_TRUSTED_POOLS, default: the insurers of this deployment's market)
    return decodeMarketInsurers(new Uint8Array(sdk.ReturnValue.toBuffer(r.returnValue)))
      .filter((i) => i.exitAt === null && TRUSTED_POOLS.includes(i.pool) && /^0x[0-9a-fA-F]{40}$/.test(i.evm)).map((i) => i.evm.toLowerCase() as `0x${string}`);
  }
  if (!marketRoot) return [];
  const registry = new Cis8004Registry(grpc);
  const out: `0x${string}`[] = [];
  for (const token of (await cis8004GetMetadata(grpc, marketRoot, 'kuasa:market'))?.split(',').filter(Boolean) ?? []) {
    const f = Object.fromEntries((await cis8004GetMetadata(grpc, token, 'kuasa:insurer') ?? '').split(';').map((kv) => kv.split('=') as [string, string]));
    if (!f.evm || !/^0x[0-9a-fA-F]{40}$/.test(f.evm)) continue;
    if ((await registry.agentOf(token).catch(() => null))?.owner !== f.pool) continue; // self-attested by its pool only
    out.push(f.evm.toLowerCase() as `0x${string}`);
  }
  return out;
}
async function externalReputation(token: string) {
  const hit = repCache.get(token);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  const link = await cis8004GetMetadata(grpc, token, 'kuasa:erc8004');
  const m = link?.match(/^eip155:11155111:(0x[0-9a-fA-F]{40}):(\d+)$/);
  let v: { count: number; average: number } | null = null;
  if (m && m[1].toLowerCase() === ERC8004_IDENTITY.toLowerCase()) {
    const id = BigInt(m[2]);
    // two-way binding: the ERC-8004 owner must name this CIS-8004 entry on Ethereum too (no borrowed reputation)
    const back = await evm.readContract({ address: ERC8004_IDENTITY, abi: REPUTATION_ABI, functionName: 'getMetadata', args: [id, 'kuasa:cis8004'] });
    const bound = Buffer.from(back.slice(2), 'hex').toString('utf8') === `ccd:testnet:<12802,0>:${token}`;
    // only insurers on the market directory rate (no Sybil raters), and never this insurer itself
    const others = bound ? (await trustedRaters()).filter((c) => c !== ownEvm) : [];
    if (others.length) {
      const [count, value, dec] = await evm.readContract({ address: ERC8004_REPUTATION, abi: REPUTATION_ABI, functionName: 'getSummary', args: [id, others, '', ''] });
      v = { count: Number(count), average: Number(value) / 10 ** dec };
    }
  }
  repCache.set(token, { at: Date.now(), v });
  return v;
}

/** Outcome of a submitted transfer: success, failed, or pending when finality is not confirmed within 30 s. */
async function txOutcomeOf(hash: string): Promise<'success' | 'failed' | 'pending'> {
  const tx = sdk.TransactionHash.fromHexString(hash);
  // the waiter keeps polling after the timeout wins the race: it must handle its own failure (a node error
  // there, e.g. HTTP 429, was an unhandled rejection that stopped the whole service)
  const done = await Promise.race([grpc.waitForTransactionFinalization(tx).then(() => true, () => false), new Promise<false>((r) => setTimeout(() => r(false), 30_000))]);
  if (!done) return 'pending';
  const st = await grpc.getBlockItemStatus(tx).catch(() => null);
  if (!st || st.status !== 'finalized' || !st.outcome) return 'pending';
  return (st.outcome.summary as { transactionType?: string }).transactionType === 'failed' ? 'failed' : 'success';
}
const toJsonBig = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? { $big: x.toString() } : x));
const fromJsonBig = (t: string) => JSON.parse(t, (_k, x) => (x && typeof x === 'object' && typeof x.$big === 'string' && Object.keys(x).length === 1 ? BigInt(x.$big) : x));
const AP2_MERCHANTS: Record<string, string> = {
  'Kuasa Cover': treasuryAcc.address,
  ...(existsSync(new URL('accounts/merchant.json', ROOT)) ? { 'Kuasa demo shop': JSON.parse(readFileSync(new URL('accounts/merchant.json', ROOT), 'utf8')).accounts.find((a: { credNumber: number }) => a.credNumber === 0).address } : {}),
};
/** The user's AP2 Intent Mandate, if the agent sends one (base64url JSON in x-ap2-intent-mandate). */
const ap2Of = (v: unknown) => { try { return v ? JSON.parse(Buffer.from(String(v), 'base64url').toString()) : undefined; } catch { return undefined; } };

/**
 * Every claim decision is published on the insurer's own CIS-8004 entry (key kuasa:decision:<id>),
 * so anyone can see which claims were paid automatically and which a human decided.
 */
function publishDecision(claimId: bigint | string, by: 'auto' | 'human' | 'panel', verdict: 'approved' | 'rejected', paid?: string) {
  if (!state.insurerAgent) return;
  const reason = svc.state().claims.find((c) => String(c.claimId) === String(claimId))?.reason;
  // metadata is ;/= delimited: only a known reason-code shape goes in, never claimant text
  const code = reason && /^[A-Z]{2}\d{2}$/.test(reason) ? `reason=${reason};` : '';
  const value = `by=${by};verdict=${verdict};paid=${paid ?? '-'};${code}at=${Math.floor(Date.now() / 1000)}`;
  const key = claimKey('decision', state.cover, claimId);
  // a decision is final: if it is already on-chain (e.g. republished after a restart), pay no fee again
  // risk score and owner alert follow only a decision written now, never a republish after a restart: a
  // restart republishes every past decision, and re-scoring them all floods the public node (HTTP 429)
  void cis8004GetMetadata(grpc, state.insurerAgent, key)
    .then(async (existing) => {
      if (existing?.includes(`verdict=${verdict};`)) return;
      await cis8004SetMetadata(grpc, state.insurerAgent!, key, value, treasury);
      if (!paid) return;
      void publishRisk(BigInt(claimId)).catch((e) => console.error('[insurer] publishing risk failed', String(claimId), (e as Error).message));
      const c = await cover.claim(BigInt(claimId));
      const p = c && await cover.policy(c.policyId);
      if (p) notifyOwner(p.agentPayer, 'Claim paid', `Kuasa Cover paid claim ${claimId} (${Number(c!.payout) / 1e6} EUDemo) for your agent ${p.agentPayer.slice(0, 8)}…: https://ccdexplorer.io/testnet/transaction/${paid}`);
    })
    .catch((e) => console.error('[insurer] publishing decision failed', String(claimId), (e as Error).message));
  if (paid) void postReputation(BigInt(claimId)).catch((e) => console.error('[insurer] ERC-8004 feedback failed', String(claimId), (e as Error).message));
}

/**
 * Payee vetting through vet402 (a payment guard on Concordium): each merchant account is mapped to its
 * agent in the Agent Registry (hosted MCP agents_by_owner), then vet402's public check gives go / no /
 * unproven from the deliveries it has observed. Cached 10 minutes per merchant; fixed hosts only.
 */
const vetCache = new Map<string, { at: number; ttl: number; verdict: 'go' | 'no' | 'unproven' }>();
const VET_CACHE_MAX = 500;
async function vetOne(merchant: string): Promise<'go' | 'no' | 'unproven'> {
  const hit = vetCache.get(merchant);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.verdict;
  const remember = (verdict: 'go' | 'no' | 'unproven', ttl: number) => {
    if (vetCache.size >= VET_CACHE_MAX) vetCache.delete(vetCache.keys().next().value!); // oldest first
    vetCache.set(merchant, { at: Date.now(), ttl, verdict });
    return verdict;
  };
  try {
    const r = await fetch('https://agent-registry-mcp.concordium.com/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agents_by_owner', arguments: { owner_account: merchant, network: 'testnet' } } }),
    });
    const raw = await r.text();
    const all = (JSON.parse(JSON.parse(raw.slice(raw.indexOf('{'))).result.content[0].text) as { agents?: { token_id: number; agent_wallet?: string | null }[] }).agents ?? [];
    // only agents whose registry wallet IS this merchant account speak for it; the worst verdict counts
    const bound = all.filter((a) => a.agent_wallet === merchant).slice(0, 5);
    if (!bound.length) return remember('unproven', 600_000);
    const verdicts = await Promise.all(bound.map((a) => fetch(`https://vet402-concordium.fly.dev/check?agent=${a.token_id}`, { signal: AbortSignal.timeout(8_000) })
      .then((x) => x.json() as Promise<{ vet402?: { verdict?: string } }>).then((v) => v.vet402?.verdict).catch(() => undefined)));
    const verdict = verdicts.includes('no') ? 'no' : verdicts.every((v) => v === 'go') ? 'go' : 'unproven';
    return remember(verdict, 600_000);
  } catch {
    return remember('unproven', 60_000); // a failed lookup is retried after a minute, not on every quote
  }
}
async function payeeVetting(merchants: string[]) {
  const out = { go: [] as string[], no: [] as string[], unproven: [] as string[] };
  const uniq = [...new Set(merchants)];
  const list = uniq.slice(0, 10); // bounded outbound work per quote
  const verdicts = await Promise.all(list.map((m) => vetOne(m)));
  list.forEach((m, i) => out[verdicts[i]].push(m));
  out.unproven.push(...uniq.slice(10)); // not vetted, so no discount can rest on them
  return out;
}

/**
 * Owner alerts through ntfy.sh (the owner subscribes to a topic in the ntfy app). The host is fixed:
 * the insurer never posts to an address a user supplied. Best effort: an alert never blocks a decision.
 */
function notifyOwner(payer: string, title: string, message: string) {
  const topic = svc.notifyTopic(payer);
  if (!topic) return;
  void fetch(`https://ntfy.sh/${topic}`, { method: 'POST', body: message, headers: { Title: title, Tags: 'shield' }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
}

/**
 * Know-your-agent score: after a paid claim the agent's risk (claims-experience premium multiplier,
 * paid claims across every book) goes on the insurer's CIS-8004 entry as kuasa:risk:<payer>, so a
 * merchant can read it over the Agent Registry MCP without asking the insurer.
 */
async function publishRisk(claimId: bigint) {
  if (!state.insurerAgent) return;
  const c = await cover.claim(claimId);
  const p = c && await cover.policy(c.policyId);
  if (!p) return;
  const r = await riskOf(p.agentPayer);
  const key = `kuasa:risk:${p.agentPayer}`;
  const score = `multiplier=${r.premiumMultiplier};paidClaims=${r.paidClaims};`;
  // decisions are republished after a restart: write only when the score changed (each write is a transaction)
  if ((await cis8004GetMetadata(grpc, state.insurerAgent, key))?.startsWith(score)) return;
  await cis8004SetMetadata(grpc, state.insurerAgent, key, `${score}at=${Math.floor(Date.now() / 1000)}`, treasury);
}

/**
 * Portable reputation, automatically: when a claim is paid, the outcome goes to the agent's ERC-8004
 * Reputation Registry entry on Ethereum Sepolia, if the agent linked one (kuasa:erc8004) and this insurer
 * has an EVM key. Same entries and the same progress file as scripts/erc8004-post.ts (never posted twice).
 * feedbackURI points at the claim on Concordium; feedbackHash is keccak256 of the feedback body, which is
 * kept in the audit log (anyone can rebuild it from the claim).
 */
const GIVE_FEEDBACK_ABI = [{ type: 'function', name: 'giveFeedback', stateMutability: 'nonpayable', inputs: [{ name: 'agentId', type: 'uint256' }, { name: 'value', type: 'int128' }, { name: 'valueDecimals', type: 'uint8' }, { name: 'tag1', type: 'string' }, { name: 'tag2', type: 'string' }, { name: 'endpoint', type: 'string' }, { name: 'feedbackURI', type: 'string' }, { name: 'feedbackHash', type: 'bytes32' }], outputs: [] }] as const;
const postingNow = new Set<string>();
const progressFile = new URL('erc8004.json', ROOT);
const readProgress = () => (existsSync(progressFile) ? JSON.parse(readFileSync(progressFile, 'utf8')) : { posted: {} }) as { posted: Record<string, { tx: string; uri: string }> };
/** Re-reads and merges before writing (the posting script shares the file), then replaces it atomically. */
const markPosted = (id: string, v: { tx: string; uri: string }) => {
  const p = readProgress();
  p.posted[id] = v;
  const tmp = new URL('erc8004.json.tmp', ROOT);
  writeFileSync(tmp, JSON.stringify(p, null, 2));
  renameSync(tmp, progressFile);
};
async function postReputation(claimId: bigint) {
  if (!ownEvm) return;
  const id = `<${state.cover},0>:${claimId}`;
  // one at a time per claim, and a 'pending' mark before the transaction: a crash after sending never
  // posts twice (a pending entry is left for a human to check against the chain)
  if (postingNow.has(id) || readProgress().posted[id]) return;
  postingNow.add(id);
  try {
  const c = await cover.claim(claimId);
  const p = c && await cover.policy(c.policyId);
  if (!c || !p || c.status.tag !== 'Paid') return;
  const score = c.kind === 'AgentMistake' ? 60 : c.kind === 'MerchantLoss' ? 30 : null; // a wrong item is the merchant's fault
  if (score === null) return;
  const link = (await cis8004GetMetadata(grpc, p.agentToken, 'kuasa:erc8004'))?.match(/^eip155:11155111:(0x[0-9a-fA-F]{40}):(\d+)$/);
  if (!link || link[1].toLowerCase() !== ERC8004_IDENTITY.toLowerCase()) return;
  const uri = `ccd:testnet:kuasa-cover:<${state.cover},0>:claim:${claimId}`;
  markPosted(id, { tx: 'pending', uri });
  const body = JSON.stringify({ agentRegistry: `eip155:11155111:${ERC8004_IDENTITY}`, agentId: Number(link[2]), value: score, tag1: 'kuasa-cover', tag2: c.kind, evidence: { network: 'ccd:testnet', contract: `<${state.cover},0>`, claimId: String(claimId), status: 'Paid' } });
  const account = privateKeyToAccount(JSON.parse(readFileSync(ownEvmKey, 'utf8')).privateKey);
  const tx = await createWalletClient({ account, chain: sepolia, transport: evmHttp(process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com') })
    .writeContract({ address: ERC8004_REPUTATION, abi: GIVE_FEEDBACK_ABI, functionName: 'giveFeedback', args: [BigInt(link[2]), BigInt(score), 0, 'kuasa-cover', c.kind, PUBLIC_URL, uri, keccak256(toBytes(body))] });
  markPosted(id, { tx, uri });
  audit.append({ kind: 'erc8004-feedback', claimId: String(claimId), tx, body });
  } finally {
    postingNow.delete(id);
  }
}

const grpc = connect();
const agentRegistry = new Cis8004Registry(grpc); // CIS-8004: agent status and its bound payment wallet
const registryIndex = BigInt(state.registry);
const coverIndex = BigInt(state.cover);
const registry = new KuasaRegistry(grpc, registryIndex);
const cover = new KuasaCover(grpc, coverIndex);
const escalation = cover.escalationRules().catch(() => null); // null before v5
/** kuasa-certificate for this cover contract (a CIS-2 token per policy, balance read live from the cover). */
const CERTIFICATES: Record<string, string> = { '13105': '13120', '13108': '13121', ...((state as { certificates?: Record<string, string> }).certificates ?? {}) };
function announceCertificate(policyId: bigint) {
  const cert = process.env.KUASA_CERTIFICATE ?? CERTIFICATES[String(coverIndex)];
  if (!cert) return;
  const param = new Uint8Array([8, ...new Uint8Array(new BigUint64Array([policyId]).buffer)]); // TokenIdU64
  void submit(grpc, Transaction.updateContract({ amount: sdk.CcdAmount.zero(), address: sdk.ContractAddress.create(BigInt(cert), 0n), receiveName: sdk.ReceiveName.fromString('kuasa_certificate.announce'), message: sdk.Parameter.fromBuffer(param.buffer) }, sdk.Energy.create(30_000)) as Transaction.Builder, operator)
    .catch((e) => console.error('[insurer] certificate announce failed', String(policyId), (e as Error).message));
}
/** The version comes from configuration (any instance after v1 is v2); a v2 contract's rules are mandatory. */
const isV2 = coverIndex !== COVER_V1;
let rules: Awaited<ReturnType<KuasaCover['rules']>> = null;
for (let i = 0; isV2 && !rules && i < 5; i++) { rules = await cover.rules(); if (!rules) await new Promise((r) => setTimeout(r, 2000)); }
if (isV2 && !rules) throw new Error(`cannot read the automation rules of kuasa-cover <${coverIndex},0>; refusing to start`);
/** v3 (bonded objections, operator bonds, per-policy terms, filing for the agent) is recognised by its bondRules view. */
const objectionBond = isV2 ? await cover.objectionBond() : null;
const isV3 = objectionBond !== null;
/** v6 (parametric claims anyone files and finalizes, keeper bounty) is recognised by its bounty view; retried, as a node hiccup reads like an older book. */
let bountyView: Awaited<ReturnType<KuasaCover['bounty']>> = null;
for (let i = 0; isV3 && !bountyView && i < 3; i++) { bountyView = await cover.bounty(); if (!bountyView) await new Promise((r) => setTimeout(r, 1500)); }
const isV6 = bountyView !== null;
const AUTO_PAY_LIMIT = rules?.autoPayLimit ?? BigInt(process.env.KUASA_AUTOPAY_LIMIT ?? 10_000_000);
const AUTO_PAY_DELAY_MS = rules?.objectionWindowMs ?? Number(process.env.KUASA_AUTOPAY_DELAY_MS ?? 120_000);
/** CIS-8004 key of an agent payer's purchase hold on the insurer's entry. */
const holdKey = (payer: string) => `kuasa:hold:${payer}`;
const fetchDoc = (url: string) => safeFetchText(url, { localOrigin: SHOP_ORIGIN });
const disclosureDir = new URL('disclosures/', ROOT);

async function eudemoBalance(address: string) {
  const info = await grpc.getAccountInfo(sdk.AccountAddress.fromBase58(address));
  const t = (info as unknown as { accountTokens?: { id: unknown; state: { balance: { value: bigint | string } } }[] }).accountTokens?.find((x) => String(x.id) === ASSET);
  return t ? BigInt(t.state.balance.value) : 0n;
}

const STATE_NAME = process.env.KUASA_STATE_FILE ?? 'insurer-state.json';
const STATE_FILE = new URL(STATE_NAME, ROOT);
const svc = new InsurerService({
  now: () => Date.now(),
  beacon: async () => sdk.BlockHash.toHexString((await grpc.getConsensusStatus()).lastFinalizedBlock),
  persist: (snapshot) => { const tmp = new URL(`${STATE_NAME}.tmp`, ROOT); writeFileSync(tmp, snapshot); renameSync(tmp, STATE_FILE); },
  operator,
  loadMandate: async (url) => {
    const mandate = MandateSchema.parse(JSON.parse(await fetchDoc(url)));
    return { mandate, id: await mandateId(mandate) };
  },
  mandateEntry: (owner, id) => registry.view(owner, id),
  identity: new MandateProofIdentity({ grpc, network: 'Testnet', fetchText: fetchDoc }),
  // the requester must sign with the agent payer key (audience: this service's public origin)
  // AP2 names merchants; their Concordium accounts (demo: the shop's payTo and the insurer's pool)
  ap2Merchant: (name) => AP2_MERCHANTS[name],
  verifyPayer: (payer, proof, action) => verifyPayerProof({ header: proof as (n: string) => string | undefined, payer, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a), action }),
  cover: {
    issuePolicy: async (p) => {
      const r = await cover.issuePolicy(p, operator);
      const id = KuasaCover.idFromEvents(r.summary, coverIndex);
      if (id !== null) announceCertificate(id); // the CIS-2 certificate shows up in wallets and explorers
      return { hash: r.hash, id };
    },
    policy: (id) => cover.policy(id),
    claim: (id) => cover.claim(id),
    ...(rules ? { autoApprove: (id: bigint) => cover.autoApprove(id, operator) } : {}),
    // v5 only (older books have no disputes): read before every automatic approval
    dispute: async (id: bigint) => ((await escalation) ? cover.dispute(id) : null),
    ...(isV3 ? {
      fileClaimFor: async (p: Parameters<KuasaCover['fileClaimFor']>[0]) => { const r = await cover.fileClaimFor(p, operator); return { hash: r.hash, id: KuasaCover.idFromEvents(r.summary, coverIndex) }; },
      setTerms: (id: bigint, t: Parameters<KuasaCover['setTerms']>[1]) => cover.setTerms(id, t, operator),
    } : {}),
    ...(isV6 ? {
      fileParametric: async (policyId: bigint, a: string, b: string) => { const r = await cover.fileParametric(policyId, a, b, operator); return { hash: r.hash, id: KuasaCover.idFromEvents(r.summary, coverIndex) }; },
      finalizeParametric: (id: bigint) => cover.finalizeParametric(id, operator),
      objectClaim: async (id: bigint) => cover.objectClaim(id, operator, await cover.nextBond(id)),
      dispute: (id: bigint) => cover.dispute(id),
      // claim ids are dense from 0: newest first, as a keeper files within minutes of the payments
      findClaim: async (policyId: bigint, orders: string[]) => {
        let top = 0n;
        while (await cover.claim(top)) top++;
        for (let id = top - 1n; id >= 0n && id >= top - 200n; id--) {
          const c = await cover.claim(id);
          if (c && c.policyId === policyId && orders.every((o) => c.orders.includes(o))) return id;
        }
        return null;
      },
    } : {}),
    assess: (id, ok, reason) => cover.assess(id, ok, reason, operator),
    decide: (id, approve) => cover.decide(id, approve, operator),
    recordPayout: (id, tx, amount) => cover.recordPayout(id, tx, amount, operator),
    markFraud: (id, hash) => cover.markFraud(id, hash, operator),
    // premium_tx is unique per premium: scan issued policies (ids are dense from 0)
    policyByPremiumTx: async (tx) => {
      for (let id = 0n; id < 10_000n; id++) {
        const p = await cover.policy(id);
        if (!p) return null;
        if (p.premiumTx === tx) return id;
      }
      return null;
    },
  },
  // receipts recorded before the move to registry v2 (v5.1 books and earlier) are read from the v1 registry
  registryEvents: async (tx) => {
    const r = await registryEventsOfTx(grpc, tx, registryIndex);
    return r?.events.length || !state.registryV1 ? r : registryEventsOfTx(grpc, tx, BigInt(state.registryV1));
  },
  // Circuit breaker: holds live on the insurer's own CIS-8004 entry, where any merchant guard can read them.
  hold: async (payer, reason) => {
    notifyOwner(payer, 'Your agent is paused', `Kuasa Cover paused ${payer.slice(0, 8)}… at every shop (${reason}). Resume it when you have checked.`);
    if (state.insurerAgent) await cis8004SetMetadata(grpc, state.insurerAgent, holdKey(payer), `hold;reason=${reason};at=${Math.floor(Date.now() / 1000)}`, treasury);
  },
  unhold: async (payer) => { if (state.insurerAgent) await cis8004SetMetadata(grpc, state.insurerAgent, holdKey(payer), `clear;by=owner;at=${Math.floor(Date.now() / 1000)}`, treasury); },
  verifyAp2Owner: (intent, owner) => verifyAp2Intent(intent, owner, (a) => grpc.getAccountInfo(a)),
  verifyDelivery: (d, signer) => verifyDeliveryNote(d, signer, (a) => grpc.getAccountInfo(a)),
  // resolution before dispute: the shop where the duplicate was paid may refund it first (opt-in on its side)
  preDispute: async (d) => {
    const r = await fetch(new URL('/rdr', SHOP_ORIGIN), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentTxs: d.paymentTxs }), signal: AbortSignal.timeout(60_000) }).catch(() => null);
    const tx = r?.ok ? ((await r.json()) as { refund?: string | null }).refund : null;
    if (typeof tx !== 'string' || !/^[0-9a-f]{64}$/.test(tx)) return null;
    // a refund closes the detection only once the chain shows it: one EUDemo transfer to the agent, of the order's amount
    const out = await grpc.waitForTransactionFinalization(sdk.TransactionHash.fromHexString(tx)).catch(() => null);
    const sum = out?.summary as unknown as { transactionType?: string; events?: { tag: string; tokenId: string; to: { address: string }; amount: { value: string }; memo?: unknown }[] } | undefined;
    // bound to this duplicate: memo "kuasa refund:<the second order>", and never a refund another detection already used
    const memoOf = (m: unknown) => (typeof m === 'string' ? m : (JSON.parse(JSON.stringify(m ?? null)) as string | null) ?? ''); // CborMemo serialises to hex
    const memo = memoOf(sdk.CborMemo.fromString(`kuasa refund:${d.orders[1]}`));
    if (svc.state().detections.some((x) => x.refundTx === tx)) return null;
    const paid = (sum?.events ?? []).filter((e) => e.tag === 'TokenTransfer' && String(e.tokenId) === ASSET && String(e.to?.address) === d.payer && memoOf(e.memo) === memo).reduce((a, e) => a + BigInt(e.amount.value), 0n);
    return sum?.transactionType === 'tokenUpdate' && paid >= d.amount ? tx : null;
  },
  // v7: the payment an oracle's claim names (null when there is no such finalized EUDemo transfer; throws to retry later)
  payment: (tx) => paymentOf(grpc, tx, ASSET),
  // the attestation the settlement oracle published next to the shop, accepted only if its sha256 is the claim's evidence
  attestation: async (sha) => {
    if (!/^[0-9a-f]{64}$/.test(sha)) return null;
    // content-addressed: any copy whose sha256 matches will do (the shop's, or the repository's docs/oracle/)
    // the hash is over the published bytes; a copy that answers but does not match counts as not matching
    const got = await Promise.all([`${SHOP_ORIGIN}/kuasa/oracle/${sha}.json`, `https://raw.githubusercontent.com/PugarHuda/kuasa/main/docs/oracle/${sha}.json`].map(async (url) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (!r) return 'unreadable' as const;
      if (!r.ok) return r.status === 404 ? 'absent' as const : 'unreadable' as const;
      const bytes = Buffer.from(await r.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== sha) return 'absent' as const;
      try { return JSON.parse(bytes.toString('utf8')) as { payment?: string; payer?: string; payTo?: string }; } catch { return 'absent' as const; }
    }));
    const doc = got.find((g) => typeof g === 'object');
    if (doc) return doc as { payment?: string; payer?: string; payTo?: string };
    if (got.includes('unreadable')) throw new Error('attestation: no copy could be read'); // asked again; the service fails closed if it lasts
    return null;
  },
  // the sellers whose payments this insurer's oracle claims may name: the shop it insures (KUASA_SELLERS to add more)
  sellers: [JSON.parse(readFileSync(new URL('accounts/merchant.json', ROOT), 'utf8')).accounts.find((a: { credNumber: number }) => a.credNumber === 0)?.address, ...(process.env.KUASA_SELLERS ?? '').split(',')].map((x) => String(x ?? '').trim()).filter(Boolean),
  // delivery oracles this insurer trusts (KUASA_ORACLES, comma-separated accounts): independent of the merchant
  verifyOracle: (r) => verifyOracleReport(r, (process.env.KUASA_ORACLES ?? '').split(',').map((x) => x.trim()).filter(Boolean), (a) => grpc.getAccountInfo(a)),
  verifyCart: (c, signer) => verifyCartMandate(c, signer, (a) => grpc.getAccountInfo(a)),
  treasuryBalance: async () => (await eudemoBalance(treasury.address.address)) - prepaid(), // sellers' SD10 deposits are not capacity
  // a busy public node (HTTP 429) can fail the full scan: retry it, then fail closed (no stale reading
  // ever underwrites: a policy issued since would be missing from it)
  capacity: async () => {
    for (let i = 0; ; i++) {
      try { const s = await solvencyNow(); return { pool: s.pool - pendingOut(), exposure: s.exposure }; }
      catch (e) { if (i >= 2) throw e; await new Promise((r) => setTimeout(r, 3000 * (i + 1))); }
    }
  },
  ...(isV3 ? { bondOf: (payer: string) => cover.bondOf(payer) } : {}),
  paidClaims: async (payer) => {
    return paidClaimsOf(payer);
  },
  book: () => bookNow(),
  euroPerEnergy: () => euroPerEnergyNow(),
  coverOf: (payer) => cover.coverOf(payer),
  autoPayLimit: AUTO_PAY_LIMIT, // smaller claims pay after the objection window (enforced by a v2 contract)
  // appeals panel: independent juror accounts (KUASA_JURORS, comma-separated)
  jurors: (process.env.KUASA_JURORS ?? '').split(',').map((x) => x.trim()).filter(Boolean),
  // staked jurors: capital in the pool is the stake; jurors against the verdict pay the jurors with it
  jurorStake: (juror) => capital.balances().find((b) => b.provider === juror)?.balance ?? 0n,
  jurorMinStake: BigInt(process.env.KUASA_JUROR_MIN_STAKE ?? 5_000_000),
  jurorPenalty: BigInt(process.env.KUASA_JUROR_PENALTY ?? 1_000_000),
  // v7: a voter against a decided vote forfeits 1% of the capital it voted with to the voters with it (KUASA_VOTER_PENALTY_BPS)
  voterPenaltyBps: Number(process.env.KUASA_VOTER_PENALTY_BPS ?? 100),
  // claim-free givebacks the buyer chose to donate (?giveback=charity on the quote) go here; unset, they go back to the buyer
  ...(process.env.KUASA_CHARITY ? { charity: process.env.KUASA_CHARITY } : {}),
  settlePanel: (moves) => {
    for (const m of moves) { capital.adjust(m.from, -m.amount); capital.adjust(m.to, m.amount); }
    saveCapital();
    audit.append({ kind: 'panel-settlement', moves: moves.map((m) => ({ ...m, amount: String(m.amount) })) });
  },
  // giveback: share of the premium returned when a policy ends without a claim
  givebackBps: BigInt(process.env.KUASA_GIVEBACK_BPS ?? 1_000),
  // market: this insurer's own pricing on top of the shared risk model (basis points; 10000 = as modelled)
  priceBps: BigInt(process.env.KUASA_PRICE_BPS ?? 10_000),
  products: PRODUCTS,
  // contribution: only the same agent's claims count (double recovery needs the same insured; anyone else
  // listing these orders elsewhere cannot reduce this agent's payout), and only what was paid or approved
  externalReputation: (token) => externalReputation(token),
  agentWallet: (token) => agentRegistry.walletOf(token),
  payeeVetting: (merchants) => payeeVetting(merchants),
  otherInsurersPaid: async (agentPayer, mine) => {
    const others = [fileCover, ...((state as { market?: { cover: string }[] }).market ?? []).map((m) => m.cover)].filter((c) => BigInt(c) !== coverIndex);
    let paid = 0n;
    for (const c of others) {
      const book = new KuasaCover(grpc, BigInt(c));
      const payerOf = new Map<bigint, string | undefined>();
      for (let id = 0n; id < 10_000n; id++) {
        const cl = await book.claim(id);
        if (!cl) break;
        if (cl.status.tag !== 'Paid' && cl.status.tag !== 'Approved') continue;
        if (!cl.orders.some((o) => mine.includes(o))) continue;
        if (!payerOf.has(cl.policyId)) payerOf.set(cl.policyId, (await book.policy(cl.policyId))?.agentPayer);
        if (payerOf.get(cl.policyId) === agentPayer) paid += cl.status.tag === 'Paid' ? cl.payout : cl.amount; // approved: counted at its full claim until paid
      }
    }
    return paid;
  },
  autoPayDelayMs: AUTO_PAY_DELAY_MS,
  pay: (to, amount, memo) => treasuryPay(to, amount, memo), // submitted; txOutcome confirms it
  txOutcome: (hash) => txOutcomeOf(hash),
  saveDisclosure: async (doc) => {
    const body = canonicalJson(doc);
    const hash = await sha256Hex(body);
    mkdirSync(disclosureDir, { recursive: true });
    writeFileSync(new URL(`${hash}.json`, disclosureDir), body);
    return hash;
  },
}, existsSync(STATE_FILE) ? readFileSync(STATE_FILE, 'utf8') : undefined);

// EU AI Act Art. 12: premiums, claim assessments, decisions and payouts are logged and anchored.
const audit = new AuditLog({ dir: new URL('audit/insurer/', ROOT), register: (d) => registerData(grpc, d, operator) })
  .start(60_000, (e) => console.error('[audit]', e.message));

// The premium is spending under the mandate: same guard as any shop, category "insurance".
const guard = new KuasaGuard({
  grpc, network: 'Testnet', registry,
  offers: { '/cover/buy': { category: 'insurance', requirements: {} } },
  recorder: operator,
  localOrigin: SHOP_ORIGIN,
});

const quoteIdOf = (ctx: unknown) => {
  const url = (ctx as { transportContext?: { request?: { adapter?: { getUrl(): string } } } })?.transportContext?.request?.adapter?.getUrl();
  return url ? new URL(url, 'http://local').searchParams.get('quoteId') ?? '' : '';
};
const payerOf = (ctx: { paymentPayload: { payload: unknown } }) =>
  (ctx.paymentPayload.payload as { signedTransaction?: { header?: { sender?: string } } })?.signedTransaction?.header?.sender ?? '';

const facilitator = new x402Facilitator().register(CONCORDIUM_TESTNET_CAIP2,
  new FacilitatorScheme({ signer: withRetry(toConcordiumFacilitatorSigner(operator.address.address, operatorAcc.key, { host: TESTNET.grpc.host, port: TESTNET.grpc.port, useTls: true }), SETTLE_RETRY) }));
const server = new x402ResourceServer(facilitator as never).register(CONCORDIUM_TESTNET_CAIP2, new ServerScheme()).registerExtension(bazaarResourceServerExtension);
const mandateHeaderOf = (ctx: unknown) =>
  (ctx as { transportContext?: { request?: { adapter?: { getHeader(n: string): string | undefined } } } })?.transportContext?.request?.adapter?.getHeader(MANDATE_HEADER);
server.onBeforeVerify((async (ctx: Parameters<KuasaGuard['beforeVerify']>[0]) => {
  const q = svc.quoteOf(quoteIdOf(ctx));
  if (!q || mandateHeaderOf(ctx) !== q.request.mandateUrl) {
    return { abort: true as const, reason: 'kuasa_cover_rejected', message: 'the premium must be paid under the mandate the quote was priced for' };
  }
  // A sponsor's premium (merchant-paid cover) is not the agent's spending: no mandate guard for it.
  const sponsored = !!q.request.sponsor && payerOf(ctx) === q.request.sponsor;
  const g = sponsored ? undefined : await guard.beforeVerify(ctx);
  if (g) return g;
  const reason = await svc.checkPurchase(quoteIdOf(ctx), payerOf(ctx), BigInt(ctx.requirements.amount));
  if (reason) {
    if (!sponsored) await guard.settleFailed(ctx); // release the budget reservation
    return { abort: true as const, reason: 'kuasa_cover_rejected', message: reason };
  }
}) as never);
server.onAfterSettle((async (ctx: Parameters<KuasaGuard['afterSettle']>[0]) => {
  await guard.afterSettle(ctx); // receipt: the premium draws down the mandate budget
  if (ctx.result.success !== false) {
    svc.markSettled(quoteIdOf(ctx)); // consumed before issuance: the quote can never back another payment
    await serialCapital(async () => { capital.reserve(ctx.result.transaction); saveCapital(); }); // a premium payment can never be booked as capital
    const policyId = await svc.issue(quoteIdOf(ctx), ctx.result.transaction);
    audit.append({ kind: 'premium', payer: payerOf(ctx), amount: ctx.requirements.amount, premiumTx: ctx.result.transaction, policyId });
  }
}) as never);
server.onAfterVerify(guard.afterVerify as never).onVerifyFailure(guard.verifyFailed as never).onVerifiedPaymentCanceled(guard.verifiedCanceled as never);
server.onSettleFailure((async (ctx: Parameters<KuasaGuard['settleFailed']>[0]) => {
  await guard.settleFailed(ctx);
  svc.releaseQuote(quoteIdOf(ctx)); // the premium did not settle: the quote may be paid again
}) as never);

const app = express();
app.use(express.json({ limit: '32kb' }));
const json = (res: express.Response, body: unknown, status = 200) => res.status(status).type('json').send(JSON.stringify(body, bigintJson));
const local = (req: express.Request) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
const consoleOnly: express.RequestHandler = (req, res, next) =>
  local(req) && [`localhost:${PORT}`, `127.0.0.1:${PORT}`].includes(req.get('host') ?? '') && req.get('x-kuasa-console') === '1' ? next() : json(res, { error: 'forbidden' }, 403);
const big = (v: unknown) => { try { return BigInt(String(v)); } catch { return -1n; } };

type Commission = { coverholder: string; amount: string; at: number; tx?: string };
const COMMISSIONS_FILE = new URL(`${STATE_NAME.replace(/\.json$/, '')}.commissions.json`, ROOT);
const commissions: Commission[] = existsSync(COMMISSIONS_FILE) ? JSON.parse(readFileSync(COMMISSIONS_FILE, 'utf8')) : [];
const writeAtomic = (f: URL, body: string) => { const tmp = new URL(`${f.pathname.split('/').pop()}.tmp`, ROOT); writeFileSync(tmp, body); renameSync(tmp, f); };
const saveCommissions = () => writeAtomic(COMMISSIONS_FILE, JSON.stringify(commissions, null, 2));
const COVERHOLDERS = (JSON.parse(readFileSync(new URL('../coverholders.json', import.meta.url), 'utf8')) as Coverholder[]).filter((c) => c.insurer === PROFILE);

/** The checkout quote GET /price signs with the insured facilitator's key (same host), or a coverholder with its own; null if it does not verify. */
const pendingBound = new Map<string, bigint>(); // coverholder -> limits being quoted right now (reserved before any await)
// signature -> expiry, kept across restarts (single use holds through a deploy)
const BINDINGS_FILE = new URL(`${STATE_NAME.replace(/\.json$/, '')}.used-bindings.json`, ROOT);
const usedBindings = new Map<string, number>(existsSync(BINDINGS_FILE) ? Object.entries(JSON.parse(readFileSync(BINDINGS_FILE, 'utf8')) as Record<string, number>) : []);
const saveBindings = () => writeAtomic(BINDINGS_FILE, JSON.stringify(Object.fromEntries(usedBindings)));
const bindingQuote = (h: string) => {
  try {
    const b = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { terms: { amount: string; premium: string; expires: number; paidBy: string; asset: string; merchant?: string; order?: string; coverholder?: string }; signature: string };
    if (typeof b.signature !== 'string' || !/^[0-9a-f]{128}$/.test(b.signature)) return null; // one spelling per signature: single use holds
    const ch = b.terms.coverholder === undefined ? undefined : COVERHOLDERS.find((c) => c.name === b.terms.coverholder);
    if (b.terms.coverholder !== undefined && !ch) return null;
    const key = ch ? createPublicKey({ key: Buffer.from(ch.publicKey, 'base64'), format: 'der', type: 'spki' }) : createPublicKey(createPrivateKey(readFileSync(new URL('../../../.kuasa/insured-facilitator-key.pem', import.meta.url))));
    return verifySig(null, Buffer.from(JSON.stringify(b.terms)), key, Buffer.from(b.signature, 'hex')) && /^\d+$/.test(b.terms.premium) && /^\d+$/.test(b.terms.amount) ? { ...b, coverholder: ch } : null;
  } catch { return null; }
};
app.get('/cover/quote', async (req, res) => {
  const mandateUrl = req.header(MANDATE_HEADER);
  if (!mandateUrl) return json(res, { refused: 'no mandate presented (x-kuasa-mandate header)' }, 400);
  const order = req.query.order ? { ref: String(req.query.order), amount: big(req.query.amount) } : undefined;
  if (order && !/^[0-9a-f]{64}$/.test(order.ref)) return json(res, { refused: 'bad order reference' }, 400);
  const sponsor = req.query.sponsor ? String(req.query.sponsor) : undefined;
  if (sponsor && !order) return json(res, { refused: 'a sponsor can pay for per-order cover only' }, 400);
  const maxAutoPay = req.query.maxAutoPay !== undefined ? big(req.query.maxAutoPay) : undefined;
  if (maxAutoPay !== undefined && maxAutoPay < 0n) return json(res, { refused: 'maxAutoPay must be a non-negative amount' }, 400);
  let priceCap: string | undefined, coverholder: string | undefined, binding: { signature: string; terms: { expires: number } } | undefined;
  if (req.header('x-kuasa-binding')) {
    // a signed checkout quote (GET /price): held for the merchant that pays, for an order of exactly that amount, until it expires
    // bound to one merchant (the sponsor) and one order, and used once
    const b = bindingQuote(req.header('x-kuasa-binding')!);
    if (!b || !sponsor || !order || b.terms.paidBy !== 'merchant' || b.terms.merchant !== sponsor || b.terms.order !== order.ref || b.terms.amount !== String(order.amount) || b.terms.expires < Date.now() || usedBindings.has(b.signature)) return json(res, { refused: 'binding quote invalid, expired, used, or not for this merchant, order and amount' }, 400);
    const why = b.coverholder && outsideAuthority(b.coverholder, b.terms, svc.coverholderBook(b.coverholder.name, b.coverholder.commissionBps).bound + (pendingBound.get(b.coverholder.name) ?? 0n), Date.now());
    if (why) return json(res, { refused: `coverholder ${b.coverholder!.name}: ${why}` }, 400);
    for (const [k, exp] of usedBindings) if (exp < Date.now()) usedBindings.delete(k);
    priceCap = b.terms.premium; binding = b; coverholder = b.coverholder?.name;
    if (coverholder) pendingBound.set(coverholder, (pendingBound.get(coverholder) ?? 0n) + BigInt(b.terms.amount)); // released below: the open quote counts in its book from then on
    usedBindings.set(b.signature, b.terms.expires); // reserved before any await: two concurrent requests cannot both use it
  }
  let quoted;
  try { quoted = await svc.quote({ ...(priceCap ? { priceCap } : {}), ...(coverholder ? { coverholder } : {}), ...(req.query.product ? { product: String(req.query.product) } : {}), mandateUrl, limit: order ? order.amount : big(req.query.limit), days: Number(req.query.days ?? 30), order, proof: (n: string) => req.header(n), ap2: ap2Of(req.header('x-ap2-intent-mandate')), acp: ap2Of(req.header('x-acp-allowance')), visa: ap2Of(req.header('x-visa-mandate')), mastercard: ap2Of(req.header('x-mastercard-intent')), sponsor, ...(maxAutoPay !== undefined ? { maxAutoPay } : {}), ...(req.query.giveback === 'charity' ? { givebackToCharity: true } : {}) }); }
  catch (e) { if (binding) usedBindings.delete(binding.signature); throw e; }
  finally { if (coverholder) pendingBound.set(coverholder, pendingBound.get(coverholder)! - order!.amount); }
  // used up only by a quote the sponsor's proof got through
  if (binding && 'refused' in quoted) usedBindings.delete(binding.signature);
  if (binding) saveBindings();
  json(res, quoted);
});

// Unknown quotes never reach the paywall.
app.get('/cover/buy', (req, res, next) => (svc.quoteOf(String(req.query.quoteId ?? '')) ? next() : json(res, { error: 'unknown or expired quote' }, 404)));
app.use(paymentMiddleware({
  'GET /cover/buy': {
    accepts: {
      scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, payTo: treasury.address.address, maxTimeoutSeconds: 120,
      price: async (ctx: { adapter: { getUrl(): string } }) => {
        const q = svc.quoteOf(new URL(ctx.adapter.getUrl(), 'http://local').searchParams.get('quoteId') ?? '');
        return { amount: String(q?.premium ?? 0n), asset: ASSET };
      },
    },
    description: 'Kuasa Cover premium', mimeType: 'application/json', serviceName: 'Kuasa Cover', tags: ['kuasa', 'insurance', 'agents'],
    // x402 Bazaar discovery: price a quote first (GET /cover/quote with a payer proof), then pay it here
    extensions: declareDiscoveryExtension({ input: { quoteId: '<from /cover/quote>' }, inputSchema: { type: 'object', properties: { quoteId: { type: 'string' } }, required: ['quoteId'] }, output: { example: { ok: true, policyId: '7' } } }),
  },
} as never, server));
app.get('/cover/buy', (req, res) => json(res, { ok: true, quoteId: req.query.quoteId, note: 'policy is issued on settlement; see /cover/status' }));

app.get('/cover/status', async (req, res) => {
  const payer = String(req.query.payer ?? '');
  try { sdk.AccountAddress.fromBase58(payer); } catch { return json(res, { error: 'bad payer' }, 400); }
  json(res, { cover: String(cover.address.index), onChain: await cover.coverOf(payer), policies: svc.state().policies.filter((p) => p.payer === payer) });
});

/** Experience rating inputs, recomputed from the cover contract (public: it is all on-chain). */
async function riskOf(payer: string) {
  sdk.AccountAddress.fromBase58(payer); // throws on a bad address
  const paidClaims = await paidClaimsOf(payer);
  return { payer, paidClaims, premiumMultiplier: Number(experienceBps(paidClaims, paidClaims)) / 10_000, source: books.map((b) => `kuasa-cover <${b.address.index},0>`).join(" + ") };
}
/** An agent's record across this insurer's books, from the chain (input of the agent-record credential). */
app.get('/record/:payer', async (req, res) => {
  try {
    const payer = req.params.payer;
    sdk.AccountAddress.fromBase58(payer);
    const { per } = await scanCover();
    const mine = per.flatMap((b) => b.policies.filter((p) => p.agentPayer === payer));
    const live = mine.filter((p) => p.status === 'Active' && Number(p.validUntilMs) > Date.now());
    json(res, { payer, claimsPaid: await paidClaimsOf(payer), policies: mine.length, liveLimit: String(live.reduce((m, p) => (p.limit > m ? p.limit : m), 0n)), liveUntil: live.length ? Math.max(...live.map((p) => Number(p.validUntilMs))) : null, since: mine.length ? Math.min(...mine.map((p) => Number(p.validFromMs))) : null });
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});
// the claims book the base rate is priced from, and the chain's euro price of energy: both public, both on-chain
app.get('/book', async (_req, res) => {
  try {
    const { demo, other } = await booksNow(); const epe = await euroPerEnergyNow().catch(() => null);
    const view = (b: Book) => { const f = bookFactor(b); return { exposureEudemoDays: Number(b.exposure) / 1e6, claimsPaid: b.claims, paid: Number(b.paid) / 1e6, premiums: Number(b.premiums) / 1e6, lossRatio: f.lossRatio, observedMonthlyRate: Number(f.observedBps) / 10_000, credibility: f.z, indicatedMultiplier: Number(f.indicatedBps) / 10_000, appliedMultiplier: Number(f.bps) / 10_000 }; };
    json(res, { pricedFrom: 'other', other: view(other), demo: view(demo), prior: 0.02, note: "Pricing reads the 'other' book: policies whose agent is not one of Kuasa's own scripted demo accounts. Demo runs pay twice on purpose, so their losses are shown here but not priced in.", demoAccounts: DEMO_ACCOUNTS.size, euroPerEnergy: epe && `${epe.numerator}/${epe.denominator}`, policyCostEudemo: epe && Number(expenseLoad(epe)) / 1e6, source: `cover contracts ${books.map((c) => `<${c.address.index},0>`).join(', ')}` });
  } catch (e) { json(res, { error: (e as Error).message }, 502); }
});
app.get('/risk/:payer', async (req, res) => { try { json(res, await riskOf(req.params.payer)); } catch (e) { json(res, { error: (e as Error).message }, 400); } });

let scrCache: { at: number; value: ReturnType<typeof capitalRequirement> | null; stress?: ReturnType<typeof stressTest> } = { at: 0, value: null };
async function solvencyNow() {
  const { policies, claims } = await scanCover();
  // the merchants each policy's mandate may pay, as recorded at sale (for "largest merchant fails")
  const merchantsOf = new Map(svc.state().policies.map((p) => [String(p.policyId), (p as { merchants?: string[] }).merchants]));
  const input = { pool: await eudemoBalance(treasury.address.address) - prepaid(), now: Date.now(), policies: policies.map((p, i) => ({ ...p, merchants: i < (scanned?.per[0]?.policies.length ?? 0) ? merchantsOf.get(String(i)) : undefined })), claims: claims.map((c) => ({ status: c.status.tag })) };
  const s = solvency(input);
  if (Date.now() - scrCache.at > 60_000) { const cr = capitalRequirement(input); scrCache = { at: Date.now(), value: cr, stress: stressTest(input, cr) }; } // simulated: at most once a minute
  return { ...s, sellerDepositsExcluded: String(prepaid()), capitalRequirement: scrCache.value, stressTest: scrCache.stress, cover: `<${state.cover},0>`, treasury: treasury.address.address, asset: ASSET, autoPayLimit: String(AUTO_PAY_LIMIT), objectionWindowMs: AUTO_PAY_DELAY_MS, rulesEnforcedOnChain: !!rules, objectionBondMicroCcd: objectionBond === null ? null : String(objectionBond) };
}

/** The insurer as an agent: its badged Agent Card, and A2A message/send for the skills on it. */
const CARD = new URL('../../../docs/agents/insurer.json', import.meta.url);
app.get('/.well-known/agent-card.json', (_req, res) => (existsSync(CARD) ? res.type('json').send(readFileSync(CARD, 'utf8')) : json(res, { error: 'card not built' }, 404)));
app.post('/a2a', async (req, res) => json(res, await handleA2a(req.body, {
  solvency: () => solvencyNow(),
  capital: () => capitalView(),
  risk: async (d) => riskOf(String(d.payer ?? '')),
  'cover-status': async (d) => {
    const payer = String(d.payer ?? '');
    sdk.AccountAddress.fromBase58(payer);
    return { onChain: await cover.coverOf(payer), policies: svc.state().policies.filter((p) => p.payer === payer) };
  },
  object: async (d) => {
    const proof = (d.proof ?? {}) as Record<string, unknown>;
    const by = String(proof['x-kuasa-payer'] ?? '');
    await svc.object(big(d.claimId), { by, reason: String(d.reason ?? ''), proof: (n: string) => (typeof proof[n] === 'string' ? (proof[n] as string) : undefined) });
    audit.append({ kind: 'claim-objection', claimId: String(d.claimId), by, reason: String(d.reason ?? '').slice(0, 280) });
    return { held: true };
  },
  // Same rules as GET /cover/quote: the requester proves control of the payer (headers as fields of `proof`).
  quote: async (d) => {
    const proof = (d.proof ?? {}) as Record<string, unknown>;
    return svc.quote({ mandateUrl: String(d.mandateUrl ?? ''), limit: big(d.limit), days: Number(d.days ?? 30), ap2: d.ap2 as never, acp: d.acp as never, visa: d.visa as never, mastercard: d.mastercard as never, proof: (n: string) => (typeof proof[n] === 'string' ? (proof[n] as string) : undefined) });
  },
})));

/** x402 discovery listing (Bazaar shape): the insurer sells cover over x402. */
app.get('/discovery/resources', (_req, res) => json(res, { x402Version: 2, items: [{ resource: `${process.env.KUASA_INSURER_PUBLIC_URL ?? PUBLIC_URL}/cover/buy`, type: 'http', method: 'GET', accepts: [{ scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, payTo: treasury.address.address, amount: 'quoted', asset: ASSET }], metadata: { description: 'Kuasa Cover premium for an AI agent', steps: ['GET /cover/quote (x-kuasa-mandate + payer proof headers)', 'GET /cover/buy?quoteId=… over x402'], agentCard: 'https://pugarhuda.github.io/kuasa/agents/insurer.json' } }] }));

app.get('/info', (_req, res) => json(res, { cover: { index: state.cover, subindex: '0' }, operator: operator.address.address, treasury: treasury.address.address, asset: ASSET }));

/** Co-signs (sponsors) a claim filing signed by the claimant, so agents never need CCD for fees. */
const sponsorBudget = new SponsorBudget(5, 3_600_000);
/** Filed on-chain but not assessed (e.g. a chain error mid-way); the console can assess them. */
const pendingAssessments = new Map<string, { claimId: bigint; receiptTxs: string[]; error: string; evidence?: ClaimEvidence }>();
/** The claimant's evidence document (its hash is checked against the on-chain claim before use). */
const evidenceOf = (v: unknown): ClaimEvidence | undefined => (v && typeof v === 'object' && (v as ClaimEvidence).v === 2 && JSON.stringify(v).length < 20_000 ? v as ClaimEvidence : undefined);

app.post('/claims/sponsor', async (req, res) => {
  const check = await checkSponsorable(req.body?.tx, cover.address, operator.address);
  if ('refused' in check) return json(res, { error: check.refused }, 400);
  const wire = JSON.parse(JSON.stringify(Transaction.toJSON(check.signable as never), jsonSafe));
  const sender = String(wire.header.sender);
  // Dry-run as the sender first: never pay fees for a filing the contract would reject.
  const dry = await grpc.invokeContract({
    contract: cover.address, invoker: sdk.AccountAddress.fromBase58(sender), method: sdk.ReceiveName.fromString('kuasa_cover.fileClaim'),
    parameter: sdk.Parameter.fromHexString(String(wire.payload.message)), energy: sdk.Energy.create(60_000),
  }).catch(() => null);
  if (!dry || dry.tag !== 'success') return json(res, { error: 'the cover contract would reject this claim' }, 400);
  if (!sponsorBudget.take(sender)) return json(res, { error: 'too many sponsored filings; try again later' }, 429);
  try {
    const sponsored = await Transaction.sponsor(check.signable as never, operator.signer);
    const hash = await grpc.sendTransaction(Transaction.finalize(sponsored));
    const summary = await grpc.waitForTransactionFinalization(hash).catch(() => null);
    // Sent but not confirmed yet: report the transaction so the claimant can follow up.
    if (!summary) return json(res, { tx: sdk.TransactionHash.toHexString(hash), claimId: null, assessment: 'pending', error: 'filing sent; finalization not confirmed yet' }, 202);
    const s = summary.summary as { transactionType?: string };
    if (s.transactionType === 'failed') return json(res, { error: 'claim rejected on-chain', summary }, 400);
    const claimId = KuasaCover.idFromEvents(summary, coverIndex);
    if (claimId === null) return json(res, { error: 'claim id missing' }, 500);
    // The receipts are submitted together with the claimant-signed filing; assessed exactly once.
    const txs = Array.isArray(req.body?.receiptTxs) ? req.body.receiptTxs.map(String).filter((t: string) => /^[0-9a-f]{64}$/.test(t)).slice(0, 4) : [];
    const filedTx = sdk.TransactionHash.toHexString(hash);
    try {
      const assessment = await svc.assessClaim(claimId, txs, evidenceOf(req.body?.evidence));
      audit.append({ kind: 'claim-assessed', claimId, filedTx, ok: assessment.ok, reason: assessment.reason, payout: assessment.payout });
      if (typeof assessment === 'object' && assessment.noEvidence) publishDecision(claimId, 'auto', 'rejected');
      json(res, { tx: filedTx, claimId, assessment });
    } catch (e) {
      pendingAssessments.set(String(claimId), { claimId, receiptTxs: txs, error: (e as Error).message, evidence: evidenceOf(req.body?.evidence) });
      json(res, { tx: filedTx, claimId, assessment: 'pending', error: (e as Error).message }, 202);
    }
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/**
 * A claim filed straight on the contract (fileClaim, the claimant paying its own fee: scripts/keeper.ts --self), so
 * filing never waits on this service: its claimant hands in the receipts and evidence here, once this service is up.
 * Only the claimant can (a payer proof bound to this action), so nobody can front-run it with bad receipts; the
 * evidence counts only if its hash is the one on-chain, and a claim is assessed once.
 */
app.post('/claims/:id/evidence', async (req, res) => {
  // claim ids are per cover contract: the claimant names the one it filed on, so a claim on another insurer never lands here
  if (String(req.body?.cover) !== String(coverIndex)) return json(res, { error: `this insurer's cover contract is <${coverIndex},0>` }, 421);
  const id = big(req.params.id);
  const c = id < 0n ? null : await cover.claim(id).catch(() => null);
  if (!c) return json(res, { error: 'no such claim on this cover contract' }, 404);
  if (c.status.tag !== 'Filed') return json(res, { error: `claim is ${c.status.tag}, not waiting for assessment` }, 409);
  const header = (n: string) => req.get(n);
  const txs = Array.isArray(req.body?.receiptTxs) ? req.body.receiptTxs.map(String).filter((t: string) => /^[0-9a-f]{64}$/.test(t)).slice(0, 4) : [];
  // the proof is bound to this claim and to exactly these receipts and this evidence: a captured proof cannot be
  // replayed with other receipts (which would get the claim rejected and counted against the claimant)
  const action = `POST /claims/${coverIndex}/${id}/evidence#${await sha256Hex(canonicalJson({ receiptTxs: txs, evidence: req.body?.evidence ?? null }))}`;
  if (!(await verifyPayerProof({ header, payer: c.claimant, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a), action, actionRequired: true }).catch(() => false))) return json(res, { error: 'claimant proof required: sign with the claimant account, bound to POST /claims/<cover>/<id>/evidence#<sha256 of the canonical {receiptTxs, evidence}> (x-kuasa-payer*)' }, 401);
  try {
    const assessment = await svc.assessClaim(id, txs, evidenceOf(req.body?.evidence));
    audit.append({ kind: 'claim-assessed', claimId: id, filedBy: 'claimant on-chain', ok: assessment.ok, reason: assessment.reason, payout: assessment.payout });
    if (assessment.noEvidence) publishDecision(id, 'auto', 'rejected');
    json(res, { claimId: id, assessment });
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

app.get('/state', consoleOnly, async (_req, res) => json(res, {
  ...svc.state(), treasury: treasury.address.address, operator: operator.address.address, cover: `<${state.cover},0>`,
  pool: await eudemoBalance(treasury.address.address).catch(() => null), // node hiccups must not hide the claims queue
  pendingAssessments: [...pendingAssessments.values()],
  audit: audit.anchors(),
}));
/** Console: assess a claim that was filed but never assessed (receipts from the filing request). */
app.post('/claims/:id/assess', consoleOnly, async (req, res) => {
  // Operator recovery: receipts from the pending filing, or supplied by the operator (console only).
  const given = Array.isArray(req.body?.receiptTxs) ? req.body.receiptTxs.map(String).filter((t: string) => /^[0-9a-f]{64}$/.test(t)).slice(0, 4) : [];
  const p = pendingAssessments.get(String(big(req.params.id))) ?? (given.length ? { claimId: big(req.params.id), receiptTxs: given as string[], error: '', evidence: undefined } : undefined);
  if (!p) return json(res, { error: 'no pending assessment for this claim' }, 404);
  try {
    const a = await svc.assessClaim(p.claimId, p.receiptTxs, p.evidence ?? evidenceOf(req.body?.evidence));
    pendingAssessments.delete(String(p.claimId));
    json(res, a);
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

app.post('/claims/:id/decision', consoleOnly, async (req, res) => {
  try {
    const d = await svc.decide(big(req.params.id), req.body?.approve === true);
    audit.append({ kind: 'claim-decided', claimId: req.params.id, approve: req.body?.approve === true, by: 'claims handler (console)', paid: d.paid, note: d.reason });
    if (req.body?.approve !== true || d.paid) publishDecision(String(req.params.id), 'human', req.body?.approve === true ? 'approved' : 'rejected', d.paid);
    json(res, d);
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});
app.post('/disclosures/:id/approve', consoleOnly, async (req, res) => {
  try { json(res, { hash: await svc.approveDisclosure(big(req.params.id)) }); } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** Every policy and claim on the cover contract (ids are sequential), cached for 30 s. */
let scanned: { at: number; per: { policies: NonNullable<Awaited<ReturnType<KuasaCover['policy']>>>[]; claims: NonNullable<Awaited<ReturnType<KuasaCover['claim']>>>[] }[]; policies: NonNullable<Awaited<ReturnType<KuasaCover['policy']>>>[]; claims: NonNullable<Awaited<ReturnType<KuasaCover['claim']>>>[] } | undefined;
const books = [cover, ...[state.coverV81, state.coverV8, state.coverV7, state.coverV6, state.coverV51, state.coverV5, state.coverV3, state.coverV2, state.coverV1].filter((c): c is string => !!c && BigInt(c) !== coverIndex).map((c) => new KuasaCover(grpc, BigInt(c)))];
let scanning: Promise<NonNullable<typeof scanned>> | null = null;
async function scanCover() {
  if (scanned && Date.now() - scanned.at < 30_000) return scanned;
  // books read side by side (each one in id order), the live one first in the result: one after another took
  // 90 s cold on the public node, past the 60 s a record request waits; callers arriving meanwhile share the scan
  // a book the node throttles past the client's own retries (a burst right after a deploy) is read again after a
  // pause, alone, instead of failing every reader
  const readBook = async (c: KuasaCover) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const policies = [];
        for (let i = 0n; ; i++) { const p = await c.policy(i); if (!p) break; policies.push(p); }
        const claims = [];
        for (let i = 0n; ; i++) { const x = await c.claim(i); if (!x) break; claims.push(x); }
        return { policies, claims };
      } catch (e) {
        if (attempt >= 3 || !isTransient(e)) throw e;
        await new Promise((r) => setTimeout(r, 5_000 * (attempt + 1) + Math.random() * 3_000));
      }
    }
  };
  return (scanning ??= Promise.all(books.map(readBook)).then((per) => (scanned = { at: Date.now(), per, policies: per.flatMap((b) => b.policies), claims: per.flatMap((b) => b.claims) })).finally(() => { scanning = null; }));
}
// ponytail: both cached 10 min so a quote and its purchase price the same; a claim paid in between moves the book
// only after the cache turns, and then the agent re-quotes ("premium changed"), as it does after its own claims
/** Kuasa's own scripted accounts (Alice, Bob, Carol, the teen, the shop...): their agents make mistakes on purpose. */
const DEMO_ACCOUNTS = new Set(readdirSync(new URL('accounts/', ROOT)).filter((f) => f.endsWith('.json')).flatMap((f) => (JSON.parse(readFileSync(new URL(`accounts/${f}`, ROOT), 'utf8')).accounts ?? []).map((a: { address: string }) => a.address)));
type Books = { demo: Book; other: Book };
let bookCache: { at: number; value: Books } | null = null;
/**
 * The claims book, from the cover contracts: period cover in force (limit x days) and the claims paid on it,
 * split by whose agent it is. Demo runs stage losses, so pricing reads only the other policyholders' book.
 */
let bookRefresh: Promise<Books> | null = null;
async function booksNow(): Promise<Books> {
  if (bookCache && Date.now() - bookCache.at < 600_000) return bookCache.value;
  // past 10 min the last book is still served at once while the next one is read behind it (a cold read of every
  // book takes 20-30 s on the public node, too long for a reader who clicked /book)
  const refresh = (bookRefresh ??= readBooks().finally(() => { bookRefresh = null; }));
  if (bookCache) { refresh.catch((e) => console.error('[book]', (e as Error).message)); return bookCache.value; }
  return refresh;
}
setTimeout(() => void booksNow().catch(() => {}), 15_000); // warm at start, so the first reader after a deploy does not wait
async function readBooks(): Promise<Books> {
  // a throttled node (HTTP 429) keeps the last good book: a few hours old at most matters little to a base rate
  const scan = await scanCover().catch((e) => { if (bookCache) return null; throw e; });
  if (!scan) return bookCache!.value;
  const now = BigInt(Date.now());
  const value: Books = { demo: { exposure: 0n, paid: 0n, claims: 0, premiums: 0n }, other: { exposure: 0n, paid: 0n, claims: 0, premiums: 0n } };
  const of = (payer: string) => (DEMO_ACCOUNTS.has(payer) ? value.demo : value.other);
  for (const b of scan.per) {
    for (const p of b.policies) {
      const bk = of(p.agentPayer);
      bk.premiums += p.premium;
      if (p.kind !== 'period') continue;
      const end = p.validUntilMs < now ? p.validUntilMs : now;
      if (end > p.validFromMs) bk.exposure += (p.limit * (end - p.validFromMs)) / 86_400_000n;
    }
    for (const c of b.claims) {
      const p = b.policies[Number(c.policyId)];
      if (c.status.tag === 'Paid' && p?.kind === 'period') { const bk = of(p.agentPayer); bk.paid += c.payout; bk.claims++; }
    }
  }
  bookCache = { at: Date.now(), value };
  return value;
}
const bookNow = async (): Promise<Book> => (await booksNow()).other;
let epeCache: { at: number; value: { numerator: bigint; denominator: bigint } } | null = null;
async function euroPerEnergyNow() {
  if (epeCache && Date.now() - epeCache.at < 600_000) return epeCache.value;
  const r = (await grpc.getBlockChainParameters()).euroPerEnergy;
  epeCache = { at: Date.now(), value: { numerator: BigInt(r.numerator), denominator: BigInt(r.denominator) } };
  return epeCache.value;
}
/** Paid claims of an agent payer, across every cover contract (policy ids are per contract). */
const paidClaimsOf = async (payer: string) => (await scanCover()).per.reduce((n, b) => n + b.claims.filter((c) => c.status.tag === 'Paid' && b.policies[Number(c.policyId)]?.agentPayer === payer).length, 0);

/** Public proof of solvency: pool vs the cover still owed by live policies, from on-chain data. */
/** How this insurer's payee vetting (vet402) would price a merchant an agent's mandate allows. Read-only. */
/**
 * The audit record for one insured agent (EU AI Act Art. 12 style record keeping), public and read-only:
 * every policy it held with this insurer and every claim on them, with the transactions that prove each
 * step and who decided it (contract rules, a human, the appeals panel). Its SHA-256 is included so a copy
 * can be checked byte for byte; the evidence itself stays on-chain.
 */
app.get('/audit-record', (req, res) => {
  const payer = String(req.query.payer ?? '');
  if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(payer)) { res.status(400).json({ error: 'payer: the agent payer account' }); return; }
  const st = svc.state();
  const tx = (h?: string) => (h && /^[0-9a-f]{64}$/.test(h) ? `https://ccdexplorer.io/testnet/transaction/${h}` : undefined);
  const policies = st.policies.filter((p) => p.payer === payer);
  const ids = new Set(policies.map((p) => String(p.policyId)));
  const record = {
    kind: 'Kuasa Cover audit record for one AI agent',
    purpose: 'Record keeping for an AI agent that spends money (in the spirit of EU AI Act Article 12): what it was allowed to do, what it was insured for, what went wrong and who decided',
    insurer: { cover: `<${state.cover},0>`, treasury: treasuryAcc.address },
    agentPayer: payer,
    generatedAt: new Date().toISOString(),
    policies: policies.map((p) => ({ policyId: String(p.policyId), kind: p.kind, holder: p.holder, limit: String(p.limit), validUntil: new Date(p.until).toISOString(), premiumPaid: tx(p.premiumTx), terms: p.terms ? { autoPayLimit: String(p.terms.autoPayLimit), objectionWindowMs: String(p.terms.objectionWindowMs), setIn: tx(p.terms.tx) } : undefined })),
    claims: st.claims.filter((c) => ids.has(String(c.policyId))).map((c) => ({
      claimId: String(c.claimId), policyId: String(c.policyId), reasonCode: c.reason ?? null, claimant: c.claimant,
      filedIn: tx((st.detections ?? []).find((d: { claimId?: unknown }) => String(d.claimId) === String(c.claimId))?.fileTx),
      evidence: { assessed: c.assessment.ok, why: c.assessment.reason, orders: c.orders.length, receipts: c.receiptTxs.map(tx) },
      decision: { verdict: c.verdict ?? 'open', by: (c as { oracle?: boolean }).oracle ? (c.reason === 'WI10' ? 'the cover contract itself (fileWrongItem checked the receipt and the shop-signed cart and delivery)' : 'the cover contract itself (a listed oracle attested the event; fileOracle assessed it)') : c.decidedBy === 'vote' ? 'the capital providers, by a vote weighted by their proven capital' : c.decidedBy === 'auto' ? ((c as { parametric?: boolean }).parametric ? 'the cover contract itself (fileParametric checked the receipts, finalizeParametric after the window)' : 'the cover contract rules (autoApprove)') : c.decidedBy === 'panel' ? 'the appeals panel' : c.verdict ? 'a human claims handler' : null, approvedIn: tx(c.autoApproveTx) },
      objections: (c.objections ?? []).length, payout: c.paid ? { tx: tx(c.paid), amount: c.amountPaid !== undefined ? String(c.amountPaid) : undefined } : null, blocked: c.payoutBlocked ?? null,
    })),
    pauses: (st.detections ?? []).filter((d: { payer?: string }) => d.payer === payer).length,
  };
  const body = JSON.stringify(record, null, 1);
  if (req.query.format === 'csv') {
    // the claims as one table, for an auditor's spreadsheet (the JSON record is the complete one)
    const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = record.claims.map((c) => [c.claimId, c.policyId, c.reasonCode, c.evidence.assessed, c.evidence.why, c.decision.verdict, c.decision.by, c.payout?.amount, c.payout?.tx, c.filedIn].map(q).join(','));
    res.type('text/csv').send(['claimId,policyId,reasonCode,assessed,why,verdict,decidedBy,payoutAmount,payoutTx,filedIn', ...rows].join(String.fromCharCode(10)));
    return;
  }
  res.json({ ...record, sha256: Buffer.from(sdk.sha256([Buffer.from(body)])).toString('hex') });
});

app.get('/payee-vetting', async (req, res) => {
  const m = String(req.query.merchant ?? '');
  if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(m)) { res.status(400).json({ error: 'merchant: a Concordium account address' }); return; }
  const v = await payeeVetting([m]);
  const verdict = v.go.length ? 'go' : v.no.length ? 'no' : 'unproven';
  res.json({ merchant: m, verdict, premiumMultiplier: verdict === 'go' ? 0.9 : verdict === 'no' ? 1.25 : 1, source: 'vet402 via the Agent Registry (agents whose agentWallet is this account; worst verdict)' });
});

// public: answered from the last reading (at most a minute old, its time in asOf) while the next one is taken in
// the background, so a reader never waits on a full scan of every book (a free-tier host took over 30 s)
// the last reading is kept on disk too, so a host waking from sleep answers at once (asOf says how old) instead of after a full scan
const SOLVENCY_FILE = new URL(`${STATE_NAME.replace(/\.json$/, '')}.solvency.json`, ROOT);
let solvencyServed: { at: number; body: Awaited<ReturnType<typeof solvencyNow>> } | null = (() => { try { return JSON.parse(readFileSync(SOLVENCY_FILE, 'utf8')); } catch { return null; } })();
let solvencyRefresh: Promise<unknown> | null = null;
const refreshSolvency = () => (solvencyRefresh ??= solvencyNow().then((body) => {
  solvencyServed = { at: Date.now(), body };
  try { writeAtomic(SOLVENCY_FILE, JSON.stringify(solvencyServed, (_k, v) => (typeof v === 'bigint' ? String(v) : v))); } catch { /* the cache still serves from memory */ }
}).finally(() => { solvencyRefresh = null; }));
setTimeout(() => void refreshSolvency().catch(() => {}), solvencyServed ? 5_000 : 30_000);
app.get('/solvency', async (_req, res) => {
  try {
    if (!solvencyServed) await refreshSolvency();
    else if (Date.now() - solvencyServed.at > 60_000) void refreshSolvency().catch((e) => console.error('[solvency]', (e as Error).message));
    json(res, { ...solvencyServed!.body, asOf: new Date(solvencyServed!.at).toISOString() });
  } catch (e) { json(res, { error: (e as Error).message }, 502); }
});

/**
 * Capital providers. The ledger is kept next to the insurer state; premiums, payouts and refunds are
 * reconciled into it every 15 s. Deposits are plain EUDemo transfers into the pool, verified on-chain.
 */
const CAPITAL_NAME = process.env.KUASA_CAPITAL_FILE ?? 'capital.json';
const CAPITAL_FILE = new URL(CAPITAL_NAME, ROOT);
const capitalSnap = existsSync(CAPITAL_FILE) ? fromJsonBig(readFileSync(CAPITAL_FILE, 'utf8')) as { ledger: ReturnType<CapitalLedger['snapshot']>; pending?: { provider: string; amount: bigint; tx: string }[]; seen?: string[]; adjustments?: { at: string; amount: bigint; reason: string }[] } : undefined;
/** Withdrawals submitted but not yet final (persisted; re-checked on startup). */
const pendingWithdrawals: { provider: string; amount: bigint; tx: string }[] = capitalSnap?.pending ?? [];
const capital = new CapitalLedger(capitalSnap?.ledger);
/** Capital operations run one at a time (deposits, withdrawals and their reconciliation). */
let capitalLock: Promise<unknown> = Promise.resolve();
const serialCapital = <T>(fn: () => Promise<T>) => { const r = capitalLock.then(fn); capitalLock = r.catch(() => undefined); return r; };
const pendingOut = () => pendingWithdrawals.reduce((a, p) => a + p.amount, 0n); // withdrawals submitted but not yet final
/**
 * Pool events already booked to capital, by transaction (premium:<tx>, payout:<tx>, refund:<tx>,
 * giveback:<tx>). Transaction hashes are unique on-chain, so a demo reset of the insurer state or a
 * switch to a new cover contract can neither skip nor double-count an event (cumulative counters could).
 */
const seenEvents = new Set<string>(capitalSnap?.seen ?? []);
const adjustments = capitalSnap?.adjustments ?? [];
const classOf = (claimId: string): RiskClass | undefined => {
  const r = svc.state().claims.find((c) => String(c.claimId) === claimId)?.reason;
  return r?.startsWith('AM') ? 'AM' : r?.startsWith('WI') ? 'WI' : r?.startsWith('ML') ? 'ML' : undefined;
};
/** Every pool event the insurer knows about now, with its booking. */
/** Sellers' SD10 deposits and escrows sitting in the pool: owed back to them, so not the providers' money (insurer profile only). */
const prepaid = (): bigint => {
  if (PROFILE !== 'insurer') return 0n;
  try {
    const d = JSON.parse(readFileSync(new URL('insured-facilitator-deposits.json', ROOT), 'utf8')) as { credit: Record<string, string> };
    return Object.values(d.credit).reduce((a, v) => a + BigInt(v), 0n) + x402Book().reduce((a, b) => a + BigInt((b as { held?: string }).held ?? 0), 0n);
  } catch { return 0n; }
};
const x402Book = (): { premium: string; premiumTx?: string; claim?: { amount: string; payoutTx?: string; fromEscrow?: boolean } }[] => {
  if (PROFILE !== 'insurer') return [];
  try { return JSON.parse(readFileSync(new URL('insured-facilitator-ledger.json', ROOT), 'utf8')); } catch { return []; }
};
function poolEvents() {
  const st = svc.state();
  return [
    ...st.policies.filter((p) => p.premium !== undefined).map((p) => ({ id: `premium:${p.premiumTx}`, book: () => capital.onPremium(p.premium!) })),
    ...st.payouts.map((p) => ({ id: `payout:${p.tx}`, book: () => capital.onPayout(p.amount, classOf(String(p.claimId)), true) })),
    ...st.refunds.filter((r) => r.tx).map((r) => ({ id: `refund:${r.tx}`, book: () => capital.onPayout(r.amount) })),
    ...st.policies.filter((p) => p.giveback?.tx).map((p) => ({ id: `giveback:${p.giveback!.tx}`, book: () => capital.onPayout(p.giveback!.amount) })),
    ...st.claims.filter((c) => c.slaCredit?.tx).map((c) => ({ id: `slacredit:${c.slaCredit!.tx}`, book: () => capital.onPayout(c.slaCredit!.amount) })),
    ...commissions.filter((c) => c.tx).map((c) => ({ id: `commission:${c.tx}`, book: () => capital.onPayout(BigInt(c.amount)) })),
    // the insured x402 facilitator (scripts/insured-facilitator.ts) collects premiums into, and pays SD10 claims from, Kuasa Cover's pool
    ...x402Book().flatMap((b) => [
      ...(b.premiumTx && b.premiumTx !== 'pending' ? [{ id: `x402premium:${b.premiumTx}`, book: () => capital.onPremium(BigInt(b.premium)) }] : []),
      // paid out of a seller's escrow (its own deposit, already in the pool but never booked as capital): not the providers' loss
      ...(b.claim?.payoutTx && !b.claim.fromEscrow ? [{ id: `x402payout:${b.claim.payoutTx}`, book: () => capital.onPayout(BigInt(b.claim!.amount)) }] : []),
    ]),
    // quota-share settlements between the market's insurers (scripts/reinsurance-settle.ts): money in is
    // premium for this pool's providers, money out is a cost they share, like a payout
    ...reinsuranceSettlements().filter((r) => r.to === treasury.address.address || r.from === treasury.address.address).map((r) => {
      const amount = BigInt(r.net) < 0n ? -BigInt(r.net) : BigInt(r.net);
      return { id: `reinsurance:${r.tx}`, book: () => (r.to === treasury.address.address ? capital.onPremium(amount) : capital.onPayout(amount)) };
    }),
  ];
}
const REINSURANCE_FILE = new URL('reinsurance.json', ROOT);
const reinsuranceSettlements = (): Settlement[] => { try { return existsSync(REINSURANCE_FILE) ? JSON.parse(readFileSync(REINSURANCE_FILE, 'utf8')).settlements ?? [] : []; } catch { return []; } };
const saveCapital = () => { const tmp = new URL(`${CAPITAL_NAME}.tmp`, ROOT); writeFileSync(tmp, toJsonBig({ ledger: capital.snapshot(), seen: [...seenEvents], adjustments, pending: pendingWithdrawals })); renameSync(tmp, CAPITAL_FILE); };
function reconcileCapital() {
  for (const e of poolEvents()) {
    if (seenEvents.has(e.id)) continue;
    seenEvents.add(e.id);
    e.book();
  }
  saveCapital();
}
/** Event ids in every insurer state file on disk (.kuasa/insurer-state*.json and archive/<run>/insurer-state.json). */
function eventsInStateFiles(): string[] {
  const files: URL[] = readdirSync(ROOT).filter((f) => /^insurer-state.*\.json$/.test(f)).map((f) => new URL(f, ROOT));
  const arch = new URL('archive/', ROOT);
  if (existsSync(arch)) for (const d of readdirSync(arch)) { const f = new URL(`archive/${d}/insurer-state.json`, ROOT); if (existsSync(f)) files.push(f); }
  const ids: string[] = [];
  for (const f of files) {
    try {
      const st = JSON.parse(readFileSync(f, 'utf8')) as { policies?: { premiumTx?: string; giveback?: { tx?: string } }[]; payouts?: { tx?: string }[]; refunds?: { tx?: string }[] };
      for (const p of st.policies ?? []) { if (p.premiumTx) ids.push(`premium:${p.premiumTx}`); if (p.giveback?.tx) ids.push(`giveback:${p.giveback.tx}`); }
      for (const p of st.payouts ?? []) if (p.tx) ids.push(`payout:${p.tx}`);
      for (const r of st.refunds ?? []) if (r.tx) ids.push(`refund:${r.tx}`);
    } catch { /* unreadable file: skip */ }
  }
  return ids;
}
const ledgerTotal = () => capital.balances().reduce((a, b) => a + b.balance, 0n);
/**
 * One-time true-up against the chain: what the providers' balances add up to must equal the pool
 * (minus withdrawals still settling). A difference is a booking error of the insurer, so the insurer's
 * own capital carries it, never outside providers; it is recorded with its reason.
 */
async function trueUp(reason: string) {
  const diff = ledgerTotal() - (await eudemoBalance(treasury.address.address) - prepaid() - pendingOut());
  if (diff === 0n) return;
  capital.adjust(treasury.address.address, -diff);
  adjustments.push({ at: new Date().toISOString(), amount: -diff, reason });
  audit.append({ kind: 'capital-true-up', amount: String(-diff), reason });
}
void (async () => {
  if (capital.balances().length === 0) { // first run: the pool as it stands is the insurer's own capital
    capital.deposit(treasury.address.address, await eudemoBalance(treasury.address.address), 'genesis');
    for (const e of poolEvents()) seenEvents.add(e.id);
    saveCapital();
  } else if (!capitalSnap?.seen) {
    // migration from cumulative counters: everything so far is booked, in every insurer state there
    // is (this one, other cover contracts, archived demo resets); the drift the counters left (state
    // resets made payouts go uncharged) is trued up once against the pool, on the record
    for (const e of poolEvents()) seenEvents.add(e.id);
    for (const id of eventsInStateFiles()) seenEvents.add(id);
    await serialCapital(async () => { await trueUp('migration from cumulative counters: payouts after an insurer state reset had gone uncharged'); saveCapital(); });
  }
  setInterval(reconcileCapital, 15_000);
})();

/** Settle a pending withdrawal once final: drop it, and roll it back if it failed. Retries on any error. */
function watchWithdrawal(p: { provider: string; amount: bigint; tx: string }) {
  const settle = async () => {
    const o = await txOutcomeOf(p.tx);
    if (o === 'pending') { setTimeout(run, 30_000); return; }
    await serialCapital(async () => {
      const i = pendingWithdrawals.indexOf(p);
      if (i < 0) return; // already settled by an earlier run
      pendingWithdrawals.splice(i, 1);
      if (o === 'failed') capital.unwithdraw(p.provider, p.amount);
      saveCapital();
    });
    audit.append({ kind: 'capital-withdrawal-settled', provider: p.provider, amount: String(p.amount), tx: p.tx, outcome: o });
  };
  const run = () => { settle().catch(() => setTimeout(run, 30_000)); };
  setTimeout(run, 30_000);
}
for (const p of pendingWithdrawals) watchWithdrawal(p); // re-check after a restart
const LOCKUP_MS = Number(process.env.KUASA_CAPITAL_LOCKUP_MS ?? 7 * 86_400_000);
/** Premium payments also land in the pool; they are never capital. */
const isPremiumTx = (tx: string) => { const st = svc.state(); return [...st.policies, ...st.unissued, ...st.needsRefund].some((p) => (p as { premiumTx?: string }).premiumTx === tx); };

const capitalView = async () => {
  const s = await solvencyNow();
  const total = capital.balances().reduce((a, b) => a + b.balance, 0n);
  const pool = { capital: total, scr: BigInt(Math.round((s.capitalRequirement?.scr ?? 0) * 1e6)) };
  return {
    pool: s.pool, exposure: s.exposure, providers: capital.balances().map((b) => ({ ...b, share: s.pool > 0n ? Number((b.balance * 10_000n) / s.pool) / 100 : 0 })),
    // Nexus-Mutual-style price of one unit of capital from the coverage of the SCR (quote only: the ledger stays pro rata)
    unitPrice: { price: unitPrice(pool), sharesFor100: sharesFor(100_000_000n, pool), curve: 'A + capital^4 / (C * SCR^3)' },
    // proof of reserves: Merkle sum root over every provider's balance; GET /reserves/<account> gives one inclusion proof
    reserves: reservesRootSafe(),
    // withdrawals waiting for the solvency floor, paid in this order (POST /capital/withdraw/cancel takes one back)
    queue: capital.queued(),
  };
};
const reserveEntries = () => capital.balances().map(({ provider, balance }) => ({ provider, balance: balance < 0n ? 0n : balance }));
function reservesRootSafe() { try { return reservesRoot(reserveEntries()); } catch (e) { return { error: (e as Error).message }; } }
// v5.1: the root is anchored on the cover contract when it changes (checked every 10 minutes), so the proof a
// provider gets from /reserves/<account> is checked against a root the insurer cannot rewrite afterwards
let anchoring = false;
async function anchorReserves() {
  if (anchoring) return;
  anchoring = true;
  try {
    const on = await cover.reservesAnchor();
    if (on === undefined) return; // a contract before v5.1
    const r = reservesRoot(reserveEntries());
    const leaves = reserveEntries().length;
    if (on && on.root === r.hash && on.sum === r.sum) return;
    const entries = reserveEntries();
    const tx = await cover.anchorReserves(r.hash, r.sum, leaves, operator);
    keepSnapshot(r.hash, entries);
    console.log(`[reserves] anchored root ${r.hash.slice(0, 12)}… sum ${Number(r.sum) / 1e6} on <${coverIndex},0>: ${tx.hash}`);
  } catch (e) { console.error('[reserves]', (e as Error).message); } finally { anchoring = false; }
}
// v7: a vote weighs each provider by the root it snapshotted when it opened, so the ledger behind every anchored root
// is kept: /reserves/<account>?root=<hash> proves a balance against that root, not only against today's
const SNAPSHOTS = new URL(`reserves-${coverIndex}.json`, ROOT);
const snapshots = new Map<string, { provider: string; balance: string }[]>(existsSync(SNAPSHOTS) ? Object.entries(JSON.parse(readFileSync(SNAPSHOTS, 'utf8'))) : []);
function keepSnapshot(root: string, entries: { provider: string; balance: bigint }[]) {
  snapshots.set(root, entries.map((e) => ({ provider: e.provider, balance: String(e.balance) })));
  while (snapshots.size > 200) snapshots.delete(snapshots.keys().next().value!);
  writeFileSync(SNAPSHOTS, JSON.stringify(Object.fromEntries(snapshots)));
}
// the root anchored before this process started is today's ledger if nothing moved since: keep it too
void cover.reservesAnchor().then((on) => { if (on) { try { const r = reservesRoot(reserveEntries()); if (r.hash === on.root && !snapshots.has(on.root)) keepSnapshot(on.root, reserveEntries()); } catch { /* an empty ledger */ } } }).catch(() => {});
setTimeout(anchorReserves, 60_000);
setInterval(anchorReserves, 10 * 60_000);
app.get('/sla', (_req, res) => json(res, svc.sla()));
app.get('/metrics', (_req, res) => json(res, { book: `<${coverIndex},0>`, ...svc.metrics() }));
app.get('/alerts', (_req, res) => json(res, svc.triggerAlerts()));
app.get('/coverholders', (_req, res) => json(res, { terms: pinView('coverholders'), coverholders: COVERHOLDERS.map(({ publicKey, ...c }) => ({ ...c, publicKey, book: (() => {
  const b = svc.coverholderBook(c.name, c.commissionBps), paid = commissions.filter((x) => x.coverholder === c.name && x.tx);
  const paidSum = paid.reduce((a, x) => a + BigInt(x.amount), 0n);
  return { ...b, commissionsPaid: paid, clawback: String(paidSum > b.commission ? paidSum - b.commission : 0n) }; // set off against its next commissions
})() })) }));
// the terms served here against the digests pinned on this insurer's CIS-8004 entry (scripts/pin-terms.ts)
const termsPin: Record<'coverholders' | 'products', { sha256: string; pinned?: string | null }> = {
  coverholders: { sha256: termsDigest(readFileSync(new URL('../coverholders.json', import.meta.url), 'utf8')) },
  products: { sha256: termsDigest(readFileSync(new URL('../products.json', import.meta.url), 'utf8')) },
};
const refreshPins = async () => { if (state.insurerAgent) for (const k of ['coverholders', 'products'] as const) termsPin[k].pinned = await cis8004GetMetadata(grpc, state.insurerAgent, `kuasa:${k}`).catch(() => termsPin[k].pinned); };
void refreshPins(); setInterval(refreshPins, 10 * 60_000);
const pinView = (k: 'coverholders' | 'products') => ({ ...termsPin[k], key: `kuasa:${k}`, onAgent: state.insurerAgent ?? null, match: termsPin[k].pinned === termsPin[k].sha256 });
app.get('/products', (_req, res) => json(res, { insurer: PROFILE, products: PRODUCTS, notWritten: PRODUCTS_ALL.filter((p) => !PRODUCTS.some((x) => x.id === p.id)).map((p) => p.id), terms: pinView('products') }));
/** A coverholder's bordereau (Lloyd's): every risk it bound for this insurer, with premium, refunds and commission. */
app.get('/coverholders/:name/bordereau', (req, res) => {
  const c = COVERHOLDERS.find((x) => x.name === req.params.name);
  if (!c) return json(res, { error: 'unknown coverholder' }, 404);
  const st = svc.state();
  const rows = st.policies.filter((p) => p.coverholder === c.name).map((p) => {
    const refunded = st.refunds.filter((r) => r.policyId === p.policyId).reduce((a, r) => a + r.amount, 0n);
    const net = (p.premium ?? 0n) - refunded;
    return { policyId: String(p.policyId), insured: p.payer, sponsor: p.sponsor ?? null, kind: p.kind, limit: String(p.limit), premium: String(p.premium ?? 0n), premiumTx: p.premiumTx, refunded: String(refunded), commission: String((net * BigInt(c.commissionBps)) / 10_000n), from: p.from ? new Date(p.from).toISOString() : null, until: new Date(p.until).toISOString() };
  });
  json(res, { coverholder: c.name, insurer: PROFILE, cover: `<${state.cover},0>`, commissionBps: c.commissionBps, at: new Date().toISOString(), rows, commissionsPaid: commissions.filter((x) => x.coverholder === c.name && x.tx) });
});
app.get('/subrogation', (_req, res) => json(res, svc.subrogation()));
app.get('/reserves', async (_req, res) => json(res, { anchored: await cover.reservesAnchor().catch(() => null), root: reservesRootSafe(), leaf: 'sha256("leaf:provider:balance")', node: 'sha256("node:lh:lsum:rh:rsum")', verify: 'verifyInclusion in packages/insurer/src/reserves.ts' }));
app.get('/reserves/:provider', (req, res) => {
  try {
    const at = typeof req.query.root === 'string' ? snapshots.get(req.query.root) : undefined;
    if (typeof req.query.root === 'string' && !at) { json(res, { error: 'no ledger kept for that root' }, 404); return; }
    const entries = at ? at.map((e) => ({ provider: e.provider, balance: BigInt(e.balance) })) : reserveEntries();
    json(res, { root: reservesRoot(entries), proof: inclusionProof(entries, req.params.provider) });
  } catch (e) { json(res, { error: (e as Error).message }, 404); }
});
app.get('/capital', async (_req, res) => { try { json(res, await capitalView()); } catch (e) { json(res, { error: (e as Error).message }, 502); } });

/** A provider sends EUDemo to the pool, then registers the transfer here (verified on-chain). */
app.post('/capital/deposit', async (req, res) => {
  const tx = String(req.body?.tx ?? '');
  if (!/^[0-9a-f]{64}$/.test(tx)) return json(res, { error: 'send { tx: <transfer hash> }' }, 400);
  try {
    const st = await grpc.getBlockItemStatus(sdk.TransactionHash.fromHexString(tx));
    if (st.status !== 'finalized' || !st.outcome) return json(res, { error: 'transaction not finalized' }, 400);
    const sum = st.outcome.summary as unknown as { transactionType?: string; events?: { tag: string; tokenId: string; from: { address: string }; to: { address: string }; amount: { value: string }; memo?: string }[] };
    const transfers = (sum.events ?? []).filter((e) => e.tag === 'TokenTransfer' && String(e.tokenId) === ASSET && String(e.to?.address) === treasury.address.address);
    if (sum.transactionType !== 'tokenUpdate' || transfers.length !== 1) return json(res, { error: 'not a single EUDemo transfer into the pool' }, 400);
    const memoHex = typeof transfers[0].memo === "string" ? transfers[0].memo : (JSON.parse(JSON.stringify(transfers[0].memo ?? null)) as string | null) ?? undefined; // CborMemo serialises to hex
    const cls = capitalClassOf(memoHex);
    if (!cls) return json(res, { error: 'a capital deposit carries the memo "kuasa capital" (or "kuasa capital:AM|WI|ML" to back one risk class, or "kuasa capital:junior" for the junior tranche)' }, 400);
    if (isPremiumTx(tx)) return json(res, { error: 'this transfer is a premium payment, not capital' }, 400);
    const provider = String(transfers[0].from.address);
    await serialCapital(async () => {
      if (svc.isPaying(provider)) throw new Error('a premium payment from this account is settling; register the deposit again in a minute');
      reconcileCapital(); // results so far belong to the providers who carried the risk
      capital.deposit(provider, BigInt(transfers[0].amount.value), tx, Date.now(), cls === 'general' ? undefined : cls);
      saveCapital();
    });
    audit.append({ kind: 'capital-deposit', provider, amount: transfers[0].amount.value, tx });
    json(res, await capitalView());
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** Pays a withdrawal already booked in the ledger (inside serialCapital); rolls it back if the payment fails. */
async function payWithdrawal(provider: string, amount: bigint) {
  let hash: string;
  try {
    hash = await treasuryPay(provider, amount, 'kuasa cover capital withdrawal');
  } catch (e) {
    capital.unwithdraw(provider, amount); // never submitted: nothing left the pool
    saveCapital();
    throw e;
  }
  // Roll back only on a final "failed". If finality is not confirmed yet the withdrawal stays
  // booked (the transfer may still land); it shows as pending in the audit log.
  const outcome = await txOutcomeOf(hash);
  if (outcome === 'failed') {
    capital.unwithdraw(provider, amount);
    saveCapital();
    throw new Error('the withdrawal transfer failed on-chain; nothing was paid');
  }
  if (outcome === 'pending') {
    audit.append({ kind: 'capital-withdrawal-pending', provider, amount: String(amount), tx: hash });
    const p = { provider, amount, tx: hash };
    pendingWithdrawals.push(p);
    saveCapital();
    watchWithdrawal(p);
  }
  return hash;
}

/**
 * Queued withdrawals paid FIFO as exposure runs off or premiums arrive (checked every 10 minutes). A failed
 * payment is rolled back and drops out of the queue; the provider asks again.
 * ponytail: a transient payment failure costs the provider its place; re-queue at the front if that bites.
 */
const drainWithdrawals = () => serialCapital(async () => {
  reconcileCapital();
  const sv = await solvencyNow();
  const due = capital.drainQueue({ pool: sv.pool - pendingOut(), exposure: sv.exposure }, Date.now(), (p) => svc.jurorBusy(p));
  saveCapital();
  for (const { provider, amount } of due) {
    try { audit.append({ kind: 'capital-withdrawal', provider, amount: String(amount), tx: await payWithdrawal(provider, amount), queued: true }); }
    catch (e) { audit.append({ kind: 'capital-withdrawal-failed', provider, amount: String(amount), queued: true, error: (e as Error).message }); }
  }
}).catch((e) => console.error('[capital] queue', (e as Error).message));
setInterval(drainWithdrawals, 10 * 60_000);

/** Coverholder commissions: what each has earned on the premiums it wrote, less what was paid, paid from the pool (a cost its providers share). */
const payCommissions = () => serialCapital(async () => {
  for (const c of COVERHOLDERS) {
    if (!c.payTo) continue;
    const owed = svc.coverholderBook(c.name, c.commissionBps).commission - commissions.filter((x) => x.coverholder === c.name).reduce((a, x) => a + BigInt(x.amount), 0n);
    if (owed < 10_000n) continue; // at least 0.01 EUDemo
    const entry: Commission = { coverholder: c.name, amount: String(owed), at: Date.now() };
    commissions.push(entry); saveCommissions(); // before paying: never twice
    try { entry.tx = await treasuryPay(c.payTo, owed, `kuasa commission:${c.name}`); saveCommissions(); audit.append({ kind: 'coverholder-commission', coverholder: c.name, amount: String(owed), tx: entry.tx }); }
    catch (e) { commissions.splice(commissions.indexOf(entry), 1); saveCommissions(); console.error('[commission]', (e as Error).message); }
  }
  reconcileCapital(); saveCapital();
}).catch((e) => console.error('[commission]', (e as Error).message));
setInterval(payCommissions, 10 * 60_000);
setTimeout(payCommissions, 60_000);

/** A provider withdraws (signed x-kuasa-payer* proof); queued (FIFO) if live cover would be left uncovered. */
app.post('/capital/withdraw', async (req, res) => {
  const provider = String(req.header('x-kuasa-payer') ?? '');
  try {
    if (!(await verifyPayerProof({ header: (n) => req.header(n), payer: provider, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }))) return json(res, { error: 'provider proof required' }, 401);
    const amount = big(req.body?.amount);
    if (svc.jurorBusy(provider)) return json(res, { error: 'this juror has a vote on an undecided appeal: its stake stays until the appeal is decided' }, 400);
    const r = await serialCapital(async () => {
      if (svc.jurorBusy(provider)) throw new Error('this juror has a vote on an undecided appeal: its stake stays until the appeal is decided');
      reconcileCapital();
      const sv = await solvencyNow();
      const w = capital.withdraw(provider, amount, { pool: sv.pool - pendingOut(), exposure: sv.exposure }, Date.now(), LOCKUP_MS); // in-flight withdrawals already left
      saveCapital();
      return w.queued ? w : { queued: false as const, tx: await payWithdrawal(provider, amount) };
    });
    if (r.queued) { audit.append({ kind: 'capital-withdrawal-queued', provider, amount: String(amount), position: r.position }); return json(res, { queued: true, position: r.position, ...(await capitalView()) }); }
    audit.append({ kind: 'capital-withdrawal', provider, amount: String(amount), tx: r.tx });
    json(res, { tx: r.tx, ...(await capitalView()) });
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** A provider takes back its queued withdrawals (signed x-kuasa-payer* proof). */
app.post('/capital/withdraw/cancel', async (req, res) => {
  const provider = String(req.header('x-kuasa-payer') ?? '');
  try {
    if (!(await verifyPayerProof({ header: (n) => req.header(n), payer: provider, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }))) return json(res, { error: 'provider proof required' }, 401);
    const amount = await serialCapital(async () => { const a = capital.cancelQueued(provider); saveCapital(); return a; });
    audit.append({ kind: 'capital-withdrawal-cancelled', provider, amount: String(amount) });
    json(res, { cancelled: amount, ...(await capitalView()) });
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** Anyone who proves control of a Concordium account (x-kuasa-payer* headers, payer = objector) can hold an automatic payout. */
app.post('/claims/:id/object', async (req, res) => {
  const by = String(req.header('x-kuasa-payer') ?? '');
  try {
    await svc.object(big(req.params.id), { by, reason: String(req.body?.reason ?? ''), proof: (n: string) => req.header(n) });
    audit.append({ kind: 'claim-objection', claimId: req.params.id, by, reason: String(req.body?.reason ?? '').slice(0, 280) });
    json(res, { held: true });
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** A human takes a claim over (no automatic payout). */
app.post('/claims/:id/hold', consoleOnly, (req, res) => {
  try { svc.hold(big(req.params.id)); json(res, { held: true }); } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** A claim's evidence document by its hash (sha256 of its canonical JSON is the claim's on-chain `evidence`). Console only: it carries the claimant's own note; publication is curated (scripts/publish-evidence.ts). */
app.get('/evidence/:hash', consoleOnly, async (req, res) => {
  for (const c of svc.state().claims) {
    if (c.evidenceDoc && await evidenceHash(c.evidenceDoc) === req.params.hash) return res.type('json').send(canonicalJson(c.evidenceDoc));
  }
  json(res, { error: 'no such evidence document' }, 404);
});

/** Appeals panel: open appeals and votes (public), and a juror's signed vote. */
app.get('/appeals', (_req, res) => json(res, svc.openAppeals()));
app.post('/appeals/:id/vote', async (req, res) => {
  const juror = String(req.header('x-kuasa-payer') ?? '');
  // the juror signs with its own account key (same signed-request format as an agent payer proof)
  const ok = await verifyPayerProof({ header: (n) => req.header(n), payer: juror, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }).catch(() => false);
  if (!ok) return json(res, { error: 'juror signature required' }, 401);
  try {
    const r = await svc.panelVote(big(req.params.id), juror, req.body?.approve === true);
    audit.append({ kind: 'panel-vote', claimId: req.params.id, juror, approve: req.body?.approve === true, decided: r.decided });
    if (r.decided && 'approve' in r) publishDecision(big(req.params.id), 'panel', r.approve ? 'approved' : 'rejected', 'paid' in r ? r.paid : undefined);
    json(res, r);
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** Owner-facing: parametric detections and the purchase hold on an agent (both public on-chain anyway). */
app.get('/detections/:payer', (req, res) => json(res, { detections: svc.detectionsOf(req.params.payer), hold: svc.holdOf(req.params.payer) }));
/** Owner rules: the policy holder signs (x-kuasa-payer* proof with the holder's account) a spending limit per hour. */
app.get('/rules/:payer', (req, res) => json(res, { rule: svc.ruleOf(req.params.payer) }));
app.post('/rules/:payer', async (req, res) => {
  const holder = String(req.header('x-kuasa-payer') ?? '');
  if (!(await verifyPayerProof({ header: (n) => req.header(n), payer: holder, audience: AUDIENCES, accountInfo: (a) => grpc.getAccountInfo(a) }).catch(() => false))) return json(res, { error: 'holder signature required' }, 401);
  try {
    const rule = req.body?.maxSpendPerHour !== undefined ? svc.setRule(req.params.payer, holder, big(req.body.maxSpendPerHour)) : svc.ruleOf(req.params.payer);
    const notify = typeof req.body?.notify === 'string' ? svc.setNotify(req.params.payer, holder, req.body.notify) : svc.notifyTopic(req.params.payer);
    audit.append({ kind: 'owner-rule', payer: req.params.payer, by: holder, maxSpendPerHour: String(rule?.maxSpendPerHour ?? 0), notify: notify ? 'set' : 'none' });
    // the topic is a secret of the holder (anyone who knows it can subscribe): never echo it back
    json(res, { rule, notify: notify ? 'set' : null });
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/** The owner resumes a paused agent (console = the owner's side in the demo). */
app.post('/holds/:payer/clear', consoleOnly, async (req, res) => {
  try {
    const cleared = await svc.clearHold(String(req.params.payer));
    if (cleared) audit.append({ kind: 'hold-cleared', payer: req.params.payer, by: 'owner (console)' });
    json(res, { cleared });
  } catch (e) { json(res, { error: (e as Error).message }, 400); }
});

/**
 * Parametric monitoring: follow finalized blocks and feed every kuasa-registry receipt to the
 * insurer, which spots duplicate orders on insured agents within seconds of the second receipt.
 */
let watchHeight: bigint | null = null;
let watching = false;
async function watchBlocks() {
  if (watching) return;
  watching = true;
  try {
    const top = await finalizedHeight(grpc);
    watchHeight ??= top - BigInt(process.env.KUASA_WATCH_LOOKBACK ?? 300); // ~10 minutes back at start
    for (let n = 0; watchHeight < top && n < 100; n++) {
      const votes: Parameters<typeof svc.onVotes>[0] = [];
      const seen = await registryReceiptsAt(grpc, watchHeight + 1n, registryIndex, { cover: coverIndex, on: (e) => votes.push(e) });
      if (votes.length) await svc.onVotes(votes);
      const found = await svc.onReceipts(seen);
      for (const d of found) {
        audit.append({ kind: 'duplicate-detected', payer: d.payer, policyId: String(d.policyId), orders: d.orders, paymentTxs: d.paymentTxs });
        console.log(`[insurer] duplicate orders detected for ${d.payer} (policy #${d.policyId}); purchases held`);
      }
      watchHeight += 1n;
    }
    await svc.publishHolds();
  } catch (e) {
    console.error('[insurer] block watch', (e as Error).message); // same height is retried next tick
  } finally {
    watching = false;
  }
}
// one public node serves every insurer on the market: a second insurer can watch less often (KUASA_WATCH_MS; 0 = off)
const WATCH_MS = Number(process.env.KUASA_WATCH_MS ?? 4_000);
if (WATCH_MS > 0) setInterval(() => { void watchBlocks(); }, WATCH_MS);

setInterval(() => { void svc.retryUnissued(); }, 60_000);
setInterval(() => { void svc.givebackExpired().catch((e) => console.error('[insurer] giveback failed', (e as Error).message)); }, 300_000);
setInterval(() => {
  const before = svc.state().refunds.length;
  void svc.refundCancelled()
    .then(() => { for (const r of svc.state().refunds.slice(before)) audit.append({ kind: 'premium-refunded', policyId: String(r.policyId), to: r.to, amount: String(r.amount), tx: r.tx }); })
    .catch((e) => console.error('[insurer] refund failed', (e as Error).message));
}, 60_000);
// claims paid automatically before this start were audited then (the set itself is not persisted)
const publishChecked = new Set<string>();
const autoAudited = new Set<string>(svc.state().claims.filter((c) => c.decidedBy === 'auto' && c.paid).map((c) => String(c.claimId)));
setInterval(() => {
  void svc.adoptOracleClaims().catch((e) => console.error('[insurer] oracle claims', (e as Error).message));
  void svc.runAutoPay().then(() => {
    for (const c of svc.state().claims) {
      if (c.decidedBy !== 'auto' || !c.paid) continue;
      // once per process: publishDecision reads first and writes only if the decision is missing on-chain
      if (!publishChecked.has(String(c.claimId))) { publishChecked.add(String(c.claimId)); publishDecision(c.claimId, 'auto', 'approved', c.paid); }
      if (autoAudited.has(String(c.claimId))) continue;
      autoAudited.add(String(c.claimId));
      audit.append({ kind: 'claim-decided', claimId: String(c.claimId), approve: true, by: c.autoApproveTx ? 'automatic, accepted on-chain by the contract rules (autoApprove)' : 'automatic (below the auto-pay limit, objection window passed)', autoApproveTx: c.autoApproveTx, paid: c.paid });
    }
  });
}, 15_000);
app.listen(PORT, process.env.HOST ?? '127.0.0.1', () => console.log(`[insurer] http://localhost:${PORT}  cover <${state.cover},0>  treasury ${treasury.address.address}`));
