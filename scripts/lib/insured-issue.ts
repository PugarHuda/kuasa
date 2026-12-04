/**
 * Kuasa Cover as a Web3 ID issuer: one "insured" credential per live policy, for the holder key the agent
 * sends. Registers it in the CIS-4 registry (issuer account = Kuasa Cover's operator), signs the attribute
 * commitments with the issuer key (web3id-sign.ts), records holder -> policy so the credential is revoked
 * when the policy ends (revokeEnded), and returns what the agent keeps: values, randomness, signature.
 * Used by the hosted POST /credential/issue (render.ts) and by insured-credential.ts.
 */
import { existsSync, readFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { connect, KuasaCover } from '@kuasa/chain';
import type { InsuredCredential } from '@kuasa/merchant';
import { CREDENTIAL_REGISTRY, issued, recordIssued } from './insured-verify.js';
import { signCommitments } from './web3id-sign.js';

const PUBLIC = 'https://kuasa-explorer.vercel.app/credentials';
const ISSUER_FILE = new URL('../../.kuasa/web3id/issuer.json', import.meta.url);

/** The issuer's Ed25519 secret (hex): env KUASA_WEB3ID_ISSUER_SECRET on a host, else .kuasa/web3id/issuer.json. */
export function issuerSecret() {
  const s = process.env.KUASA_WEB3ID_ISSUER_SECRET ?? (existsSync(ISSUER_FILE) ? (JSON.parse(readFileSync(ISSUER_FILE, 'utf8')) as { secret: string }).secret : '');
  if (!/^[0-9a-f]{64}$/i.test(s)) throw new Error('no Web3 ID issuer key (KUASA_WEB3ID_ISSUER_SECRET or .kuasa/web3id/issuer.json)');
  return s;
}

const busy = new Set<string>();

export async function issueInsured(p: { issuer: { address: sdk.AccountAddress.Type; signer: sdk.AccountSigner }; cover: string; policyId: bigint; holder: string; payer?: string }): Promise<Omit<InsuredCredential, 'holderSecret' | 'holderPublic'>> {
  if (!/^[0-9a-f]{64}$/i.test(p.holder)) throw new Error('holder: 32-byte Ed25519 public key, hex');
  const grpc = connect();
  const policy = await new KuasaCover(grpc, BigInt(p.cover)).policy(p.policyId);
  if (!policy || policy.status !== 'Active' || Number(policy.validUntilMs) <= Date.now()) throw new Error(`policy ${p.policyId} is not live`);
  if (p.payer && String(policy.agentPayer) !== p.payer) throw new Error(`policy ${p.policyId} does not cover ${p.payer}`);
  const key = `${p.cover}:${p.policyId}`;
  // one credential per policy: retries cannot fill the registry. ponytail: a lost credential needs the operator
  if (busy.has(key) || issued().some((c) => `${c.cover}:${c.policyId}` === key)) throw new Error(`policy ${p.policyId} already has a credential`);
  busy.add(key);
  try {
    const registry = await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(CREDENTIAL_REGISTRY), 0n));
    // a holder key is registered once (CIS-4 refuses a second entry, and a revoked one stays revoked)
    const values = { insurer: 'Kuasa Cover', coverContract: p.cover, policyId: Number(p.policyId), validUntil: { type: 'date-time' as const, timestamp: new Date(Number(policy.validUntilMs)).toISOString() } };
    const signed = await signCommitments({ global: await grpc.getCryptographicParameters(), values, holder: p.holder, issuer: { index: Number(CREDENTIAL_REGISTRY), subindex: 0 }, signKey: issuerSecret() });
    const h = await registry.registerCredential(p.issuer.signer, { senderAddress: p.issuer.address, energy: sdk.Energy.create(10_000) }, {
      holderPubKey: p.holder, holderRevocable: true, validFrom: sdk.Timestamp.fromDate(new Date()),
      validUntil: sdk.Timestamp.fromMillis(Number(policy.validUntilMs)), metadataUrl: { url: `${PUBLIC}/insured-metadata.json` },
    });
    const out = await grpc.waitForTransactionFinalization(h);
    if (out.summary.type !== 'accountTransaction' || out.summary.transactionType === 'failed') throw new Error('registerCredential rejected (holder key already registered?)');
    const registerTx = sdk.TransactionHash.toHexString(h);
    recordIssued({ holder: p.holder, cover: p.cover, policyId: String(p.policyId), registerTx });
    return { values, ...signed, registry: { index: CREDENTIAL_REGISTRY, subindex: '0' }, registerTx };
  } finally {
    busy.delete(key);
  }
}

