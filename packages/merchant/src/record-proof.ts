import * as sdk from '@concordium/web-sdk';

/**
 * "Clean agent" as a Web3 ID credential (CIS-4, its own registry: a registry has one credential type). Kuasa
 * Cover issues one per agent payer with its record across Kuasa books; the agent proves to a seller, in zero
 * knowledge, only range facts such as "no paid claims" and "cover limit >= X". The seller can give a discount
 * without learning the history, the policy or the payer.
 *
 *   seller -> agent  : a fresh 32-byte challenge (challengeStore in insured-proof.ts)
 *   agent  -> seller : proveRecord(grpc, credential, challenge, { maxClaimsPaid: 0, minLimit })
 *   seller           : verifyRecord(grpc, presentation, challenge, { registry, maxClaimsPaid: 0, minLimit })
 *
 * Integers are u64 attributes (bigint in the SDK); a range statement is lower <= value < upper (upper exclusive).
 */
export const RECORD_CREDENTIAL_TYPE = 'KuasaAgentRecordCredential';
export const RECORD_PROOF_HEADER = 'x-kuasa-record-proof';
export const RECORD_CHALLENGE_HEADER = 'x-kuasa-record-challenge';
const U64_MAX = 2n ** 64n - 1n;

/** What the agent keeps (secret: the holder key, the values and their randomness). */
export type RecordCredential = {
  holderSecret: string;
  holderPublic: string;
  /** limit in micro-EUDemo */
  values: { claimsPaid: number; ordersCovered: number; limit: number; since: { type: 'date-time'; timestamp: string } };
  randomness: Record<string, string>;
  signature: string;
  registry: { index: string | bigint; subindex: string | bigint };
  registerTx?: string;
};
/** What a seller asks: at most this many paid claims, a cover limit of at least this (micro-EUDemo). */
export type RecordAsk = { maxClaimsPaid?: number; minLimit?: bigint };

type Grpc = sdk.ConcordiumGRPCClient;
type Range = { attributeTag: 'claimsPaid' | 'limit'; lower: bigint; upper: bigint };

/** The range checks an ask stands for, in a fixed order. At least one, or the proof would say nothing. */
export function recordRanges(ask: RecordAsk): Range[] {
  const out: Range[] = [];
  if (ask.maxClaimsPaid !== undefined) {
    if (!Number.isSafeInteger(ask.maxClaimsPaid) || ask.maxClaimsPaid < 0) throw new Error('maxClaimsPaid: a non-negative integer');
    out.push({ attributeTag: 'claimsPaid', lower: 0n, upper: BigInt(ask.maxClaimsPaid) + 1n });
  }
  if (ask.minLimit !== undefined) {
    if (typeof ask.minLimit !== 'bigint' || ask.minLimit < 0n || ask.minLimit >= U64_MAX) throw new Error('minLimit: micro-EUDemo, a u64 bigint');
    out.push({ attributeTag: 'limit', lower: ask.minLimit, upper: U64_MAX });
  }
  if (!out.length) throw new Error('ask for maxClaimsPaid and/or minLimit');
  return out;
}

/** The statement a holder proves for an ask, about a credential in `registry`. */
export function recordStatement(registry: sdk.ContractAddress.Type, ask: RecordAsk) {
  const ranges = recordRanges(ask);
  return new sdk.Web3StatementBuilder()
    .addForVerifiableCredentials([registry], (b) => { for (const r of ranges) b.addRange(r.attributeTag, r.lower, r.upper); })
    .getStatements()[0].statement;
}

/** True only if `statement` is exactly the ask's range checks: nothing missing, nothing weaker, nothing extra. */
export function recordStatementOk(statement: readonly unknown[], ask: RecordAsk) {
  const want = recordRanges(ask);
  const int = (v: unknown) => (typeof v === 'bigint' || typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)) ? BigInt(v) : undefined);
  return statement.length === want.length && want.every((w) => statement.some((s) => {
    const x = s as { type?: string; attributeTag?: string; lower?: unknown; upper?: unknown };
    return x.type === 'AttributeInRange' && x.attributeTag === w.attributeTag && int(x.lower) === w.lower && int(x.upper) === w.upper;
  }));
}

/** The agent's proof of the ask; only the range facts are revealed. Refuses if its record does not meet the ask. */
export async function proveRecord(grpc: Grpc, cred: RecordCredential, challenge: string, ask: RecordAsk) {
  const reg = sdk.ContractAddress.create(BigInt(cred.registry.index), BigInt(cred.registry.subindex));
  const v = cred.values;
  const attributes = { claimsPaid: BigInt(v.claimsPaid), ordersCovered: BigInt(v.ordersCovered), limit: BigInt(v.limit), since: v.since };
  const unmet = recordRanges(ask).find((r) => !(attributes[r.attributeTag] >= r.lower && attributes[r.attributeTag] < r.upper));
  if (unmet) throw new Error(`this agent's record does not meet the ask (${unmet.attributeTag})`);
  const statement = recordStatement(reg, ask);
  return sdk.getVerifiablePresentation({
    request: { challenge, credentialStatements: [{ id: sdk.createWeb3IdDID('Testnet', cred.holderPublic, reg.index, reg.subindex), statement, type: ['VerifiableCredential', 'ConcordiumVerifiableCredential', RECORD_CREDENTIAL_TYPE] }] },
    globalContext: await grpc.getCryptographicParameters(),
    commitmentInputs: [sdk.createWeb3CommitmentInput(cred.holderSecret, { id: `did:ccd:testnet:pkc:${cred.holderPublic}`, attributes }, cred.randomness, cred.signature)],
  }).toString();
}

/**
 * The seller's check: the proof, that the issuer is Kuasa's record registry, that the credential is Active
 * on-chain (a replaced record is revoked), that it answers the seller's challenge, and that it proves exactly
 * the seller's ask.
 */
export async function verifyRecord(grpc: Grpc, presentation: unknown, challenge: string, opts: RecordAsk & { registry: { index: bigint; subindex: bigint } }) {
  if (!/^[0-9a-f]{64}$/i.test(challenge ?? '')) throw new Error('challenge required: the 32-byte hex value the shop sent the agent');
  recordRanges(opts); // a malformed or empty ask is the seller's error, not an invalid proof
  const p = sdk.VerifiablePresentation.fromString(typeof presentation === 'string' ? presentation : JSON.stringify(presentation));
  const pub = await sdk.getPublicData(grpc, 'Testnet', p);
  const r = sdk.verifyPresentation(p, await grpc.getCryptographicParameters(), pub.map((d) => d.inputs)); // throws if the proof is wrong
  const creds = (p as unknown as { verifiableCredential: { issuer: string; credentialSubject: { statement: unknown[] } }[] }).verifiableCredential;
  const issuedByKuasa = creds.length === 1 && creds[0].issuer === `did:ccd:testnet:sci:${opts.registry.index}:${opts.registry.subindex}/issuer`;
  const challengeMatches = r.challenge === challenge;
  const active = pub.length === 1 && pub[0].status === sdk.CIS4.CredentialStatus.Active;
  const statementOk = creds.length === 1 && recordStatementOk(creds[0].credentialSubject.statement, opts);
  return { valid: issuedByKuasa && challengeMatches && active && statementOk, issuedByKuasa, status: pub.map((d) => sdk.CIS4.CredentialStatus[d.status]), challengeMatches, statementOk, proven: creds.map((c) => c.credentialSubject.statement) };
}
