/**
 * Issues an owner's mandate for its agent: the owner proves attributes (Verify & Access V1, bound to the
 * agent), the mandate document is published under .kuasa/public and its hash issued on kuasa-registry.
 * Used by setup.ts (first issue) and try.ts (a fresh mandate once the hosted demo's budget runs low).
 * The caller owns `state` and saves it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { ConcordiumGRPCClient } from '@concordium/web-sdk';
import { KuasaRegistry, TESTNET, wallet, type Wallet } from '@kuasa/chain';
import { canonicalJson, type Mandate, mandateId, proofBinding, sha256Hex } from '@kuasa/core';
import { loadProfile } from './identity.js';
import { createMandateProof } from './proof.js';

export const PUBLIC_URL = process.env.KUASA_PUBLIC_URL ?? 'http://localhost:4021';
export const AGENT_REGISTRY = { index: 12802n, subindex: 0n };
const PUB = new URL('../../.kuasa/public/', import.meta.url);
const ASSET = process.env.KUASA_ASSET ?? 'EUDemo'; // allow-listed euro PLT (6 decimals)
const UNIT = 1_000_000n;

export type MandateState = {
  registry?: string;
  agents: Record<string, string>;
  mandates: Record<string, { id: string; owner: string; payer: string; issueTx: string; proofAnchorTx: string }>;
  market?: { treasury: string; operator: string }[];
};

export const acct = (name: string, n: number): Wallet => { const a = loadProfile(name).accounts.find((x) => x.credNumber === n)!; return wallet(a.address, a.key); };

export function publish(path: string, body: string) {
  const f = new URL(path, PUB);
  mkdirSync(new URL('.', f), { recursive: true });
  writeFileSync(f, body);
  return `${PUBLIC_URL}/kuasa/${path}`;
}

/** Issues `name`'s mandate (replacing any earlier one in state); the agent must already be registered. */
export async function issueMandate(grpc: ConcordiumGRPCClient, state: MandateState, name: string, want: { minAge?: number; euResidency?: boolean }) {
  const owner = acct(name, 0);
  const payer = acct(name, 1);
  const tokenId = state.agents[name];
  if (!tokenId) throw new Error(`${name}'s agent is not registered`);
  const merchantPayTo = acct('merchant', 0).address.address;
  const insurerTreasury = acct('insurer', 0).address.address;
  const agent: Mandate['agent'] = { registry: { index: String(AGENT_REGISTRY.index), subindex: '0', tokenId }, payer: payer.address.address };
  const proof = await createMandateProof(grpc, loadProfile(name), 1, proofBinding({ network: TESTNET.caip2, agent }), want);
  const now = Math.floor(Date.now() / 1000);
  const m: Mandate = {
    v: 1, network: TESTNET.caip2,
    principal: { kind: 'person', account: owner.address.address, displayName: name },
    agent,
    scope: {
      // premiums to the insurer are spending under the mandate like any other purchase
      asset: ASSET, maxPerOrder: String(50n * UNIT), maxTotal: String(150n * UNIT),
      categories: ['groceries', 'wine', 'insurance'], merchants: [merchantPayTo, insurerTreasury, ...(state.market ?? []).map((x) => x.treasury)], // the owner names every insurer the agent may pay
      validFrom: now - 60, validUntil: now + 30 * 86400,
    },
    proof: { auditRecordUri: publish(`proof/${name}.json`, proof.json), auditRecordSha256: await sha256Hex(proof.json) },
    createdAt: now,
  };
  const uri = publish(`mandate/${name}.json`, canonicalJson(m));
  const id = await mandateId(m);
  const r = await new KuasaRegistry(grpc, BigInt(state.registry!)).issue({
    id, payer: payer.address.address, agentRegistry: AGENT_REGISTRY, agentToken: tokenId, uri,
    maxTotal: BigInt(m.scope.maxTotal), validUntilMs: BigInt(m.scope.validUntil) * 1000n,
    recorders: [acct('merchant', 1).address.address, acct('insurer', 1).address.address, ...(state.market ?? []).map((x) => x.operator)], // each insurer records the premiums it is paid against the budget
  }, owner);
  state.mandates[name] = { id, owner: owner.address.address, payer: payer.address.address, issueTx: r.hash, proofAnchorTx: proof.anchorTx };
  return state.mandates[name];
}
