/**
 * Kuasa Cover as a Web3 ID issuer: one "insured" credential per live policy, for the holder key the agent
 * sends. Registers it in the CIS-4 registry (issuer account = Kuasa Cover's operator), signs the attribute
 * commitments with the issuer key (web3id-sign.ts), records holder -> policy so the credential is revoked
 * when the policy ends (revokeEnded), and returns what the agent keeps: values, randomness, signature.
 * Used by the hosted POST /credential/issue (render.ts) and by insured-credential.ts.
 */
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { loadProfile } from './identity.js';
import * as sdk from '@concordium/web-sdk';
import { connect, KuasaCover } from '@kuasa/chain';
import type { InsuredCredential } from '@kuasa/merchant';
import { CREDENTIAL_REGISTRY, issued, recordIssued } from './insured-verify.js';
import { signCommitments } from './web3id-sign.js';

const PUBLIC = 'https://kuasa-explorer.vercel.app/credentials';
/**
 * The issuer's Ed25519 key, derived from Kuasa Cover's operator account key (insurer#1): wherever that
 * account can sign, the issuer key exists too, so no separate secret has to travel to a host.
 * ponytail: derived, not stored; a KMS-held issuer key is the production version.
 */
export function issuerKey() {
  const operator = loadProfile('insurer').accounts.find((a) => a.credNumber === 1)!;
  const seed = createHash('sha256').update(`kuasa web3id issuer v1:${operator.key}`).digest();
  const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const x = (createPublicKey(priv).export({ format: 'jwk' }) as { x: string }).x;
  return { secret: seed.toString('hex'), public: Buffer.from(x, 'base64url').toString('hex') };
}

const busy = new Set<string>();

export async function issueInsured(p: { issuer: { address: sdk.AccountAddress.Type; signer: sdk.AccountSigner }; cover: string; policyId: bigint; holder: string; payer?: string; /** called right before the registry transaction; may throw to refuse (quotas) */ beforeSubmit?: () => void }): Promise<Omit<InsuredCredential, 'holderSecret' | 'holderPublic'>> {
  if (!/^[0-9a-f]{64}$/i.test(p.holder)) throw new Error('holder: 32-byte Ed25519 public key, hex');
  const grpc = connect();
  const policy = await new KuasaCover(grpc, BigInt(p.cover)).policy(p.policyId);
  if (!policy || policy.status !== 'Active' || Number(policy.validUntilMs) <= Date.now()) throw new Error(`policy ${p.policyId} is not live`);
  if (p.payer && String(policy.agentPayer) !== p.payer) throw new Error(`policy ${p.policyId} does not cover ${p.payer}`);
  const key = `${p.cover}:${p.policyId}`;
  if (busy.has(key)) throw new Error('already issuing for this policy');
  // a policy has one live credential: a new holder key (say the agent lost its copy) replaces the old one, revoked below
  const earlier = issued().filter((c) => c.registry === CREDENTIAL_REGISTRY && `${c.cover}:${c.policyId}` === key && c.holder !== p.holder);
  busy.add(key);
  try {
    const registry = await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(CREDENTIAL_REGISTRY), 0n));
    // a holder key is registered once (CIS-4 refuses a second entry, and a revoked one stays revoked)
    const values = { insurer: 'Kuasa Cover', coverContract: p.cover, policyId: Number(p.policyId), validUntil: { type: 'date-time' as const, timestamp: new Date(Number(policy.validUntilMs)).toISOString() } };
    const signed = await signCommitments({ global: await grpc.getCryptographicParameters(), values, holder: p.holder, issuer: { index: Number(CREDENTIAL_REGISTRY), subindex: 0 }, signKey: issuerKey().secret });
    p.beforeSubmit?.();
    const h = await registry.registerCredential(p.issuer.signer, { senderAddress: p.issuer.address, energy: sdk.Energy.create(10_000) }, {
      holderPubKey: p.holder, holderRevocable: true, validFrom: sdk.Timestamp.fromMillis(Date.now() - 60_000), // block time lags the clock: a credential valid "from now" reads NotActivated to a proof made right after
      validUntil: sdk.Timestamp.fromMillis(Number(policy.validUntilMs)), metadataUrl: { url: `${PUBLIC}/insured-metadata.json` },
    });
    const out = await grpc.waitForTransactionFinalization(h);
    if (out.summary.type !== 'accountTransaction' || out.summary.transactionType === 'failed') throw new Error('registerCredential rejected (holder key already registered?)');
    const registerTx = sdk.TransactionHash.toHexString(h);
    for (const c of earlier) {
      if ((await registry.credentialStatus(c.holder)) !== sdk.CIS4.CredentialStatus.Active) continue;
      const rh = await registry.revokeCredentialAsIssuer(p.issuer.signer, { senderAddress: p.issuer.address, energy: sdk.Energy.create(10_000) }, c.holder, 'replaced by a new credential for the same policy');
      await grpc.waitForTransactionFinalization(rh);
    }
    recordIssued({ holder: p.holder, cover: p.cover, policyId: String(p.policyId), registerTx, registry: CREDENTIAL_REGISTRY });
    return { values, ...signed, registry: { index: CREDENTIAL_REGISTRY, subindex: '0' }, registerTx };
  } finally {
    busy.delete(key);
  }
}

