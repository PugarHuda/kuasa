/**
 * A shop's check of an agent's "insured" Web3 ID presentation: the zero-knowledge proof, that the issuer is
 * Kuasa Cover's CIS-4 registry, the credential status on-chain (revoked or expired is not insured), and
 * that the proof answers the shop's own challenge.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { verifyInsured as verifyInsuredWith } from '@kuasa/merchant';
import { connect, KuasaCover } from '@kuasa/chain';

export const CREDENTIAL_REGISTRY = process.env.KUASA_CREDENTIALS ?? '13239';
/** The first registry (issuer key on the laptop only): its credentials still verify and are still revoked. */
export const LEGACY_REGISTRY = '13236';

/** The public check (POST /credential/verify): any age of proof, since anyone may re-verify a published one. */
export async function verifyInsured(presentation: unknown, challenge: string) {
  const at = (r: string) => verifyInsuredWith(connect(), presentation, challenge, { registry: { index: BigInt(r), subindex: 0n }, maxAgeMs: Infinity });
  const r = await at(CREDENTIAL_REGISTRY);
  return r.issuedByKuasa ? r : at(LEGACY_REGISTRY);
}

/**
 * Credentials Kuasa Cover issued, with the policy each one stands for: written by the issuer
 * (insured-credential.ts) when it registers one, read here. A credential must not outlive its policy: when
 * the policy is cancelled, used up or ended, the issuer revokes it on-chain (revokeEnded, every 10 minutes).
 * ponytail: a JSON file shipped with the code (the demo agent's policy is public anyway); an issuer keeps
 * holder -> policy in its own database, since it links a holder key to the policy the proof hides.
 */
type Issued = { holder: string; cover: string; policyId: string; registerTx: string; registry?: string };
export const ISSUED_FILE = new URL('./issued-credentials.json', import.meta.url); // issued from the laptop, shipped
const HOSTED_FILE = new URL('../../.kuasa/issued-credentials.json', import.meta.url); // issued by the hosted service
const read = (f: URL) => (existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Issued[]) : []);
export const issued = () => [...read(ISSUED_FILE), ...read(HOSTED_FILE)];
export const recordIssued = (c: Issued) => writeFileSync(HOSTED_FILE, JSON.stringify([...read(HOSTED_FILE), c], null, 2));

export async function revokeEnded(issuer: { address: sdk.AccountAddress.Type; signer: sdk.AccountSigner }, log: (s: string) => void = console.log) {
  const grpc = connect();
  const registries = new Map<string, sdk.CIS4Contract>();
  for (const c of issued()) {
    const idx = c.registry ?? LEGACY_REGISTRY; // records without one predate the second registry
    if (!registries.has(idx)) registries.set(idx, await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(idx), 0n)));
    const registry = registries.get(idx)!;
    if ((await registry.credentialStatus(c.holder)) !== sdk.CIS4.CredentialStatus.Active) continue;
    const p = await new KuasaCover(grpc, BigInt(c.cover)).policy(BigInt(c.policyId));
    if (p && p.status === 'Active' && Number(p.validUntilMs) > Date.now()) continue;
    const h = await registry.revokeCredentialAsIssuer(issuer.signer, { senderAddress: issuer.address, energy: sdk.Energy.create(10_000) }, c.holder, 'policy ended');
    await grpc.waitForTransactionFinalization(h);
    log(`[credentials] policy ${c.policyId} ended: its "insured" credential is revoked, https://ccdexplorer.io/testnet/transaction/${sdk.TransactionHash.toHexString(h)}`);
  }
}
