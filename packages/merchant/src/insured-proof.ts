import { randomBytes } from 'node:crypto';
import * as sdk from '@concordium/web-sdk';

/**
 * "Insured" as a Web3 ID credential (CIS-4). Kuasa Cover issues one per policy; the agent proves to a seller,
 * in zero knowledge, only that a market insurer covers it past today. The seller learns neither the policy,
 * the dates, nor even which account pays.
 *
 *   seller -> agent  : a fresh 32-byte challenge (single use)
 *   agent  -> seller : proveInsured(credential, challenge)   (x-kuasa-insured-proof, base64url)
 *   seller           : verifyInsured(grpc, presentation, challenge)  (proof + issuer + on-chain status)
 */
export const INSURED_CREDENTIAL_TYPE = 'KuasaInsuredCredential';
/** Kuasa Cover's CIS-4 registry on testnet. */
export const KUASA_CREDENTIALS = { index: 13239n, subindex: 0n } as const;
export const INSURED_PROOF_HEADER = 'x-kuasa-insured-proof';
export const INSURED_CHALLENGE_HEADER = 'x-kuasa-insured-challenge';
export const MARKET_INSURERS = ['Kuasa Cover', 'Kuasa Re'];

/** What the agent keeps (secret: the holder key, the values and their randomness). */
export type InsuredCredential = {
  holderSecret: string;
  holderPublic: string;
  values: { insurer: string; coverContract: string; policyId: number; validUntil: { type: 'date-time'; timestamp: string } };
  randomness: Record<string, string>;
  signature: string;
  registry?: { index: string | bigint; subindex: string | bigint };
  registerTx?: string;
};

type Grpc = sdk.ConcordiumGRPCClient;
const regOf = (c: InsuredCredential) => sdk.ContractAddress.create(BigInt(c.registry?.index ?? KUASA_CREDENTIALS.index), BigInt(c.registry?.subindex ?? 0n));

export const newChallenge = () => randomBytes(32).toString('hex');

/** The agent's proof: insurer in the market, cover valid past now. Nothing else is revealed. */
export async function proveInsured(grpc: Grpc, cred: InsuredCredential, challenge: string, now = new Date()) {
  const reg = regOf(cred);
  const statement = new sdk.Web3StatementBuilder()
    .addForVerifiableCredentials([reg], (b) => b.addMembership('insurer', MARKET_INSURERS).addRange('validUntil', now, new Date('9999-12-31T00:00:00Z')))
    .getStatements()[0].statement;
  const v = cred.values;
  const subject = { id: `did:ccd:testnet:pkc:${cred.holderPublic}`, attributes: { insurer: v.insurer, coverContract: v.coverContract, policyId: BigInt(v.policyId), validUntil: v.validUntil } };
  return sdk.getVerifiablePresentation({
    request: { challenge, credentialStatements: [{ id: sdk.createWeb3IdDID('Testnet', cred.holderPublic, reg.index, reg.subindex), statement, type: ['VerifiableCredential', 'ConcordiumVerifiableCredential', INSURED_CREDENTIAL_TYPE] }] },
    globalContext: await grpc.getCryptographicParameters(),
    commitmentInputs: [sdk.createWeb3CommitmentInput(cred.holderSecret, subject, cred.randomness, cred.signature)],
  }).toString();
}

/**
 * The seller's check: the proof itself, that the issuer is Kuasa's registry, that the credential is Active
 * on-chain (revoked or expired is not insured), that it proves the market-insurer + valid-now statement, and
 * that it answers the seller's own challenge (else an old presentation could be replayed).
 */
export async function verifyInsured(grpc: Grpc, presentation: unknown, challenge: string, opts: { registry?: { index: bigint; subindex: bigint }; maxAgeMs?: number } = {}) {
  const registry = opts.registry ?? KUASA_CREDENTIALS;
  const maxAge = opts.maxAgeMs ?? 10 * 60_000; // "valid past <lower>": the proof must have been made just now
  if (!/^[0-9a-f]{64}$/i.test(challenge ?? '')) throw new Error('challenge required: the 32-byte hex value the shop sent the agent');
  const p = sdk.VerifiablePresentation.fromString(typeof presentation === 'string' ? presentation : JSON.stringify(presentation));
  const pub = await sdk.getPublicData(grpc, 'Testnet', p);
  const r = sdk.verifyPresentation(p, await grpc.getCryptographicParameters(), pub.map((d) => d.inputs)); // throws if the proof is wrong
  const creds = (p as unknown as { verifiableCredential: { issuer: string; credentialSubject: { statement: { type: string; attributeTag: string; set?: string[]; lower?: unknown }[] } }[] }).verifiableCredential;
  const issuedByKuasa = creds.length > 0 && creds.every((c) => c.issuer === `did:ccd:testnet:sci:${registry.index}:${registry.subindex}/issuer`);
  const challengeMatches = r.challenge === challenge;
  const active = pub.length > 0 && pub.every((d) => d.status === sdk.CIS4.CredentialStatus.Active);
  // the statement must be the one a seller cares about, not any statement about the credential
  const statementOk = creds.length > 0 && creds.every((c) => {
    const s = c.credentialSubject.statement;
    const m = s.find((x) => x.type === 'AttributeInSet' && x.attributeTag === 'insurer');
    const range = s.find((x) => x.type === 'AttributeInRange' && x.attributeTag === 'validUntil') as { lower?: { timestamp?: string } } | undefined;
    const lower = Date.parse(range?.lower?.timestamp ?? '');
    return !!m && (m.set ?? []).every((i) => MARKET_INSURERS.includes(i)) && Number.isFinite(lower) && lower >= Date.now() - maxAge;
  });
  return { valid: issuedByKuasa && challengeMatches && active && statementOk, issuedByKuasa, status: pub.map((d) => sdk.CIS4.CredentialStatus[d.status]), challengeMatches, statementOk, proven: creds.map((c) => c.credentialSubject.statement) };
}

/** Single-use challenges a seller hands out (5 minutes). ponytail: in memory; a shared store across instances. */
export function challengeStore(ttlMs = 5 * 60_000, now = Date.now) {
  const open = new Map<string, number>();
  return {
    issue() {
      if (open.size > 10_000) for (const [c, t] of open) if (now() - t > ttlMs) open.delete(c);
      if (open.size > 10_000) throw new Error('too many open challenges');
      const c = newChallenge();
      open.set(c, now());
      return c;
    },
    /** True once per challenge, and only while fresh. */
    take(c: string) {
      const t = open.get(c);
      open.delete(c);
      return t !== undefined && now() - t <= ttlMs;
    },
  };
}
