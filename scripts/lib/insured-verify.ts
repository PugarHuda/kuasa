/**
 * A shop's check of an agent's "insured" Web3 ID presentation: the zero-knowledge proof, that the issuer is
 * Kuasa Cover's CIS-4 registry, the credential status on-chain (revoked or expired is not insured), and
 * that the proof answers the shop's own challenge.
 */
import { readFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { connect, KuasaCover } from '@kuasa/chain';

export const CREDENTIAL_REGISTRY = process.env.KUASA_CREDENTIALS ?? '13236';

/** `challenge` is the shop's own fresh value: without it an old presentation could be replayed. */
export async function verifyInsured(presentation: unknown, challenge: string) {
  if (!/^[0-9a-f]{64}$/i.test(challenge ?? '')) throw new Error('challenge required: the 32-byte hex value the shop sent the agent');
  const p = sdk.VerifiablePresentation.fromString(typeof presentation === 'string' ? presentation : JSON.stringify(presentation));
  const grpc = connect();
  const pub = await sdk.getPublicData(grpc, 'Testnet', p);
  const r = sdk.verifyPresentation(p, await grpc.getCryptographicParameters(), pub.map((d) => d.inputs)); // throws if the proof is wrong
  const creds = (p as unknown as { verifiableCredential: { issuer: string; credentialSubject: { statement: unknown } }[] }).verifiableCredential;
  const issuedByKuasa = creds.length > 0 && creds.every((c) => c.issuer === `did:ccd:testnet:sci:${CREDENTIAL_REGISTRY}:0/issuer`);
  const challengeMatches = r.challenge === challenge;
  const active = pub.length > 0 && pub.every((d) => d.status === sdk.CIS4.CredentialStatus.Active);
  return { valid: issuedByKuasa && challengeMatches && active, issuedByKuasa, status: pub.map((d) => sdk.CIS4.CredentialStatus[d.status]), challengeMatches, proven: creds.map((c) => c.credentialSubject.statement) };
}

/**
 * Credentials Kuasa Cover issued, with the policy each one stands for: written by the issuer
 * (insured-credential.ts) when it registers one, read here. A credential must not outlive its policy: when
 * the policy is cancelled, used up or ended, the issuer revokes it on-chain (revokeEnded, every 10 minutes).
 * ponytail: a JSON file shipped with the code (the demo agent's policy is public anyway); an issuer keeps
 * holder -> policy in its own database, since it links a holder key to the policy the proof hides.
 */
export const ISSUED_FILE = new URL('./issued-credentials.json', import.meta.url);
export const issued = () => (JSON.parse(readFileSync(ISSUED_FILE, 'utf8')) as { holder: string; cover: string; policyId: string; registerTx: string }[]);

export async function revokeEnded(issuer: { address: sdk.AccountAddress.Type; signer: sdk.AccountSigner }, log: (s: string) => void = console.log) {
  const grpc = connect();
  const registry = await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(CREDENTIAL_REGISTRY), 0n));
  for (const c of issued()) {
    if ((await registry.credentialStatus(c.holder)) !== sdk.CIS4.CredentialStatus.Active) continue;
    const p = await new KuasaCover(grpc, BigInt(c.cover)).policy(BigInt(c.policyId));
    if (p && p.status === 'Active' && Number(p.validUntilMs) > Date.now()) continue;
    const h = await registry.revokeCredentialAsIssuer(issuer.signer, { senderAddress: issuer.address, energy: sdk.Energy.create(10_000) }, c.holder, 'policy ended');
    await grpc.waitForTransactionFinalization(h);
    log(`[credentials] policy ${c.policyId} ended: its "insured" credential is revoked, https://ccdexplorer.io/testnet/transaction/${sdk.TransactionHash.toHexString(h)}`);
  }
}
