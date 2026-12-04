/**
 * Kuasa Cover as issuer of "agent record" credentials (KuasaAgentRecordCredential, record-registry.ts): one live
 * credential per agent payer, for the holder key the agent sends. A new holder key, or a changed record,
 * replaces the earlier credential, which is revoked. Same derived issuer key as the "insured" credential.
 * The caller supplies the history (claims paid, orders covered, current limit, first policy) from Kuasa's books.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { connect } from '@kuasa/chain';
import type { RecordCredential } from '@kuasa/merchant';
import { issuerKey } from './insured-issue.js';
import { signCommitments } from './web3id-sign.js';

const PUBLIC = 'https://kuasa-explorer.vercel.app/credentials';
const STATE = new URL('../../.kuasa/state.json', import.meta.url);
/** The record registry: KUASA_RECORD_CREDENTIALS, else state.recordRegistry (written by record-registry.ts). */
export function recordRegistry() {
  const r = process.env.KUASA_RECORD_CREDENTIALS ?? (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')).recordRegistry : undefined) ?? '13254'; // the testnet registry (record-registry.ts)
  if (!/^\d+$/.test(String(r ?? ''))) throw new Error('no record registry: run scripts/record-registry.ts');
  return String(r);
}
/** ponytail: a record is a snapshot; it expires in a day so a seller never sees one older than that. Revoke on a paid claim for tighter. */
const VALID_MS = 24 * 3_600_000;

type RecordIssued = { holder: string; payer: string; registry: string; registerTx: string; issuedAt: string; history: { claimsPaid: number; ordersCovered: number; limit: string; since: string } };
const FILE = new URL('../../.kuasa/record-credentials.json', import.meta.url);
export const recordsIssued = () => (existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as RecordIssued[]) : []);
const recordIssued = (c: RecordIssued) => writeFileSync(FILE, JSON.stringify([...recordsIssued(), c], null, 2));

const busy = new Set<string>();

export async function issueRecord(p: {
  issuer: { address: sdk.AccountAddress.Type; signer: sdk.AccountSigner };
  payer: string;
  holder: string;
  /** limit: micro-EUDemo of the current policy's cover limit; since: start of the first policy */
  history: { claimsPaid: number; ordersCovered: number; limit: bigint; since: Date; /** the live policy's end: a record never outlives the cover it states */ until?: Date };
  /** called right before the registry transaction; may throw to refuse (quotas) */
  beforeSubmit?: () => void;
}): Promise<Omit<RecordCredential, 'holderSecret' | 'holderPublic'>> {
  if (!/^[0-9a-f]{64}$/i.test(p.holder)) throw new Error('holder: 32-byte Ed25519 public key, hex');
  const h = p.history;
  for (const [k, n] of [['claimsPaid', h.claimsPaid], ['ordersCovered', h.ordersCovered]] as const) if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${k}: a non-negative integer`);
  // the WASI signer reads JSON numbers: keep the limit exact
  if (h.limit < 0n || h.limit > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('limit: micro-EUDemo, 0 to 2^53');
  if (!(h.since instanceof Date) || !Number.isFinite(h.since.getTime()) || h.since.getTime() > Date.now()) throw new Error('since: a past date');
  const registryIdx = recordRegistry();
  if (busy.has(p.payer)) throw new Error('already issuing a record for this payer');
  // one live record per payer: every earlier one (another holder key, or the same key with an older record) is revoked below
  const earlier = recordsIssued().filter((c) => c.registry === registryIdx && c.payer === p.payer);
  if (earlier.some((c) => c.holder.toLowerCase() === p.holder.toLowerCase())) throw new Error('this holder key already has a record: CIS-4 registers a key once, send a fresh one');
  busy.add(p.payer);
  try {
    const grpc = connect();
    const registry = await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(registryIdx), 0n));
    const values = { claimsPaid: h.claimsPaid, ordersCovered: h.ordersCovered, limit: Number(h.limit), since: { type: 'date-time' as const, timestamp: h.since.toISOString() } };
    const signed = await signCommitments({ global: await grpc.getCryptographicParameters(), values, holder: p.holder, issuer: { index: Number(registryIdx), subindex: 0 }, signKey: issuerKey().secret });
    p.beforeSubmit?.();
    const tx = await registry.registerCredential(p.issuer.signer, { senderAddress: p.issuer.address, energy: sdk.Energy.create(10_000) }, {
      holderPubKey: p.holder, holderRevocable: true, validFrom: sdk.Timestamp.fromMillis(Date.now() - 60_000), // block time lags the clock
      validUntil: sdk.Timestamp.fromMillis(Math.min(Date.now() + VALID_MS, h.until?.getTime() ?? Infinity)), metadataUrl: { url: `${PUBLIC}/record-metadata.json` },
    });
    const out = await grpc.waitForTransactionFinalization(tx);
    const sum = out.summary as { type?: string; transactionType?: string } | null;
    if (sum?.type !== 'accountTransaction' || sum.transactionType === 'failed') throw new Error('registerCredential rejected (holder key already registered?)');
    const registerTx = sdk.TransactionHash.toHexString(tx);
    recordIssued({ holder: p.holder, payer: p.payer, registry: registryIdx, registerTx, issuedAt: new Date().toISOString(), history: { claimsPaid: h.claimsPaid, ordersCovered: h.ordersCovered, limit: String(h.limit), since: values.since.timestamp } });
    for (const c of earlier) {
      if ((await registry.credentialStatus(c.holder)) !== sdk.CIS4.CredentialStatus.Active) continue;
      const rh = await registry.revokeCredentialAsIssuer(p.issuer.signer, { senderAddress: p.issuer.address, energy: sdk.Energy.create(10_000) }, c.holder, 'replaced by a newer record for the same payer');
      await grpc.waitForTransactionFinalization(rh);
    }
    return { values, ...signed, registry: { index: registryIdx, subindex: '0' }, registerTx };
  } finally {
    busy.delete(p.payer);
  }
}

/**
 * A record must not keep saying more than the books do: when a payer's paid claims grew or its cover limit fell
 * below what its live record states (a claim paid, a policy ended or cancelled), that record is revoked.
 * `current(payer)` reads the books; render.ts runs this every 10 minutes and after each paid claim it sees.
 */
export async function revokeStaleRecords(issuer: { address: sdk.AccountAddress.Type; signer: sdk.AccountSigner }, current: (payer: string) => Promise<{ claimsPaid: number; limit: bigint }>, log: (s: string) => void = console.log) {
  const grpc = connect();
  const regs = new Map<string, sdk.CIS4Contract>();
  for (const c of recordsIssued()) {
    if (!regs.has(c.registry)) regs.set(c.registry, await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(c.registry), 0n)));
    const reg = regs.get(c.registry)!;
    if ((await reg.credentialStatus(c.holder)) !== sdk.CIS4.CredentialStatus.Active) continue;
    const now = await current(c.payer);
    if (now.claimsPaid <= c.history.claimsPaid && now.limit >= BigInt(c.history.limit)) continue;
    const h = await reg.revokeCredentialAsIssuer(issuer.signer, { senderAddress: issuer.address, energy: sdk.Energy.create(10_000) }, c.holder, 'the record changed');
    await grpc.waitForTransactionFinalization(h);
    log(`[records] ${c.payer.slice(0, 8)}…'s record changed (claims ${c.history.claimsPaid} -> ${now.claimsPaid}, limit ${c.history.limit} -> ${now.limit}): revoked https://ccdexplorer.io/testnet/transaction/${sdk.TransactionHash.toHexString(h)}`);
  }
}
