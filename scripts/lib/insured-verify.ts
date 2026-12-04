/**
 * A shop's check of an agent's "insured" Web3 ID presentation: the zero-knowledge proof, that the issuer is
 * Kuasa Cover's CIS-4 registry, the credential status on-chain (revoked or expired is not insured), and
 * that the proof answers the shop's own challenge.
 */
import * as sdk from '@concordium/web-sdk';
import { connect, KuasaCover } from '@kuasa/chain';

export const CREDENTIAL_REGISTRY = process.env.KUASA_CREDENTIALS ?? '13236';

export async function verifyInsured(presentation: unknown, challenge?: string) {
  const p = sdk.VerifiablePresentation.fromString(typeof presentation === 'string' ? presentation : JSON.stringify(presentation));
  const grpc = connect();
  const pub = await sdk.getPublicData(grpc, 'Testnet', p);
  const r = sdk.verifyPresentation(p, await grpc.getCryptographicParameters(), pub.map((d) => d.inputs)); // throws if the proof is wrong
  const creds = (p as unknown as { verifiableCredential: { issuer: string; credentialSubject: { statement: unknown } }[] }).verifiableCredential;
  const issuedByKuasa = creds.length > 0 && creds.every((c) => c.issuer === `did:ccd:testnet:sci:${CREDENTIAL_REGISTRY}:0/issuer`);
  const challengeMatches = !challenge || r.challenge === challenge;
  const active = pub.length > 0 && pub.every((d) => d.status === sdk.CIS4.CredentialStatus.Active);
  return { valid: issuedByKuasa && challengeMatches && active, issuedByKuasa, status: pub.map((d) => sdk.CIS4.CredentialStatus[d.status]), challengeMatches, proven: creds.map((c) => c.credentialSubject.statement) };
}

/**
 * Credentials Kuasa Cover issued, with the policy each one stands for. A credential must not outlive its
 * policy: when the policy is cancelled, used up or ended, the issuer revokes it on-chain (revokeEnded).
 * ponytail: the demo agent's credentials, listed here; an issuer keeps this in its own database.
 */
export const ISSUED = [{ holder: '8caaa7293d9832887e0210c7bb32cb967abf361ba4d9a7de0e8ac0e317ba3ee3', cover: 13105n, policyId: 9n }];

export async function revokeEnded(issuer: { address: sdk.AccountAddress.Type; signer: sdk.AccountSigner }, log: (s: string) => void = console.log) {
  const grpc = connect();
  const registry = await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(CREDENTIAL_REGISTRY), 0n));
  for (const c of ISSUED) {
    if ((await registry.credentialStatus(c.holder)) !== sdk.CIS4.CredentialStatus.Active) continue;
    const p = await new KuasaCover(grpc, c.cover).policy(c.policyId);
    if (p && p.status === 'Active' && Number(p.validUntilMs) > Date.now()) continue;
    const h = await registry.revokeCredentialAsIssuer(issuer.signer, { senderAddress: issuer.address, energy: sdk.Energy.create(10_000) }, c.holder, 'policy ended');
    await grpc.waitForTransactionFinalization(h);
    log(`[credentials] policy ${c.policyId} ended: its "insured" credential is revoked, https://ccdexplorer.io/testnet/transaction/${sdk.TransactionHash.toHexString(h)}`);
  }
}
