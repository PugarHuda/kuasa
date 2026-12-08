import {
  AccountAddress, type AccountSigner, buildBasicAccountSigner, CcdAmount, type ConcordiumGRPCClient, ContractAddress, ContractEvent,
  DataBlob, Energy, Parameter, ReceiveName, ReturnValue, TransactionExpiry, TransactionHash,
} from '@concordium/web-sdk';
import { createHash } from 'node:crypto';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { Transaction } from '@concordium/web-sdk/transactions';
import {
  type ClaimKind, type CoverView, decodeClaim, decodeCoverView, decodePolicy, decodeRegistryEvent, encodeAssess, encodeCoverQuery,
  encodeDecide, encodeFileClaim, encodeFraud, encodeIssuePolicy, encodePayout, encodeU64, type IssuePolicyParams, type RegistryEvent,
  decodeViewResult, encodeIncident, encodeIssue, encodeMandateKey, encodeReceipt, encodeRevoke,
  type IssueParams, type MandateEntry, decodeBond, decodeTerms, encodeAccount, encodeSetTerms, type PolicyTerms,
} from '@kuasa/core';

export const TESTNET = {
  caip2: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  grpc: { host: 'grpc.testnet.concordium.com', port: 20000 },
  explorer: 'https://ccdexplorer.io/testnet',
} as const;

export function connect(host: string = TESTNET.grpc.host, port: number = TESTNET.grpc.port, tls = true): ConcordiumGRPCClient {
  return withRetry(new ConcordiumGRPCNodeClient(host, port, tls ? credentials.createSsl() : credentials.createInsecure(), { timeout: 15_000 }));
}

/** A busy public node answers HTTP 429 / UNAVAILABLE: worth retrying (the request was not served). */
export const isTransient = (e: unknown) => /\b429\b|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|Deadline exceeded/i.test(`${(e as { code?: string })?.code ?? ''} ${(e as Error)?.message ?? ''}`);

/**
 * Every promise-returning client call is retried on a transient node error with exponential backoff
 * (0.5, 1, 2, 4, 8 s). Only reads and idempotent submissions go through the client: a sendBlockItem that
 * was rejected with 429 was never accepted, so resending the same signed item is safe. Streams pass through.
 */
/**
 * A finalized token transfer of `asset` (sender, recipient, amount, block time), or null when the chain has no such
 * transfer under that hash. Throws while it is not finalized yet or the node cannot answer, so callers ask again.
 */
export async function paymentOf(grpc: ConcordiumGRPCClient, tx: string, asset: string): Promise<{ from: string; to: string; amount: bigint; at: number } | null> {
  if (!/^[0-9a-f]{64}$/.test(tx)) return null;
  let st;
  try { st = await grpc.getBlockItemStatus(TransactionHash.fromHexString(tx)); } catch (e) { if (/not.?found/i.test((e as Error).message)) return null; throw e; }
  if (st.status !== 'finalized') throw new Error('not finalized yet');
  const sum = st.outcome.summary as unknown as { transactionType?: string; sender?: { address?: string }; events?: { tag: string; tokenId: string; from?: { address: string }; to?: { address: string }; amount: { value: string | bigint } }[] };
  const ev = sum.transactionType === 'tokenUpdate' ? (sum.events ?? []).find((e) => e.tag === 'TokenTransfer' && String(e.tokenId) === asset) : undefined;
  if (!ev?.to) return null;
  const at = (await grpc.getBlockInfo(st.outcome.blockHash)).blockSlotTime.getTime();
  return { from: String(ev.from?.address ?? sum.sender?.address ?? ''), to: String(ev.to.address), amount: BigInt(ev.amount.value), at };
}

export function withRetry<T extends object>(client: T, delays = [500, 1_000, 2_000, 4_000, 8_000]): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const first = v.apply(receiver, args);
        if (!(first instanceof Promise)) return first;
        return (async () => {
          let p: Promise<unknown> = first;
          for (let i = 0; ; i++) {
            try { return await p; } catch (e) {
              if (i >= delays.length || !isTransient(e)) throw e;
              await new Promise((r) => setTimeout(r, delays[i] * (0.75 + Math.random() / 2)));
              p = v.apply(receiver, args);
            }
          }
        })();
      };
    },
  });
}

/**
 * Backoff for an x402 facilitator's signer (withRetry(toConcordiumFacilitatorSigner(...), SETTLE_RETRY)): once the
 * payment is broadcast, a throttled node must not end the settlement, or the buyer pays and the seller refuses to
 * deliver. Waiting for finalization again is harmless; a resent item the node had refused was never accepted.
 */
export const SETTLE_RETRY = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/** An account that can sign: address + exported Ed25519 key (single-key accounts). */
export type Wallet = { address: AccountAddress.Type; signer: AccountSigner };

export const wallet = (address: string, privateKeyHex: string): Wallet => ({
  address: AccountAddress.fromBase58(address),
  signer: buildBasicAccountSigner(privateKeyHex),
});

/** Uint8Array to a standalone ArrayBuffer (web-sdk takes ArrayBuffer). */
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;

export const bigintJson = (_: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

/**
 * Signs (optionally with a sponsor co-signing and paying the fee), submits and waits
 * for finalization. With a sponsor, the sender never needs CCD.
 */
export async function submit(grpc: ConcordiumGRPCClient, tx: Transaction.Builder, from: Wallet, sponsor?: Wallet) {
  // Several processes sign for the same account (e.g. shop attester + console incident): a nonce
  // taken by a concurrent sender is retried with a fresh one. Rejected => nothing was submitted.
  let hash: Awaited<ReturnType<ConcordiumGRPCClient['sendTransaction']>>;
  const header = { ...tx.header };
  for (let attempt = 0; ; attempt++) {
    const { nonce } = await grpc.getNextAccountNonce(from.address);
    // a builder takes metadata (and a sponsor) once: every attempt starts from the unconfigured transaction
    const configured = new Transaction.Builder({ ...header }, tx.payload).addMetadata({ sender: from.address, nonce, expiry: TransactionExpiry.futureMinutes(10) });
    const signable = sponsor
      ? await Transaction.sponsor(await Transaction.sign(configured.addSponsor(sponsor.address).build(), from.signer) as Parameters<typeof Transaction.sponsor>[0], sponsor.signer)
      : await Transaction.sign(configured.build(), from.signer);
    try { hash = await grpc.sendTransaction(Transaction.finalize(signable)); break; } catch (e) {
      if (attempt >= 4 || !/duplicate nonce/i.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500));
    }
  }
  const summary = await grpc.waitForTransactionFinalization(hash);
  return { hash: TransactionHash.toHexString(hash), summary };
}

const jsonSafe = (_k: string, v: unknown) =>
  typeof v === 'bigint' ? (v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v.toString()) : v;

/**
 * An unsigned transaction for `sender` to sign in their own wallet: the service that prepares it
 * never holds the key. Returns the SDK's signable JSON (nonce and a 30-minute expiry filled in).
 */
export async function prepareTx(grpc: ConcordiumGRPCClient, tx: Transaction.Builder, sender: string) {
  const from = AccountAddress.fromBase58(sender);
  const { nonce } = await grpc.getNextAccountNonce(from);
  const signable = tx.addMetadata({ sender: from, nonce, expiry: TransactionExpiry.futureMinutes(30) }).build();
  return JSON.parse(JSON.stringify(Transaction.toJSON(signable as never), jsonSafe)) as Record<string, unknown>;
}

/** The wallet side: sign a prepared transaction with the sender's own key and submit it. */
export async function signAndSend(grpc: ConcordiumGRPCClient, json: unknown, from: Wallet) {
  const signable = Transaction.signableFromJSON(json);
  const signed = await Transaction.sign(signable, from.signer);
  const hash = await grpc.sendTransaction(Transaction.finalize(signed as never));
  const summary = await grpc.waitForTransactionFinalization(hash);
  return { hash: TransactionHash.toHexString(hash), summary };
}

/** Anchors bytes on-chain (Verify & Access requests and audit records use this). */
export const registerData = (grpc: ConcordiumGRPCClient, data: Uint8Array, from: Wallet, sponsor?: Wallet) =>
  submit(grpc, Transaction.registerData({ data: new DataBlob(ab(data)) }) as Transaction.Builder, from, sponsor);

/** Client for the kuasa-registry contract. Mandates are keyed by (owner, id). */
export class KuasaRegistry {
  readonly address: ContractAddress.Type;
  constructor(readonly grpc: ConcordiumGRPCClient, index: bigint, subindex = 0n) {
    this.address = ContractAddress.create(index, subindex);
  }

  async view(owner: string, id: string): Promise<MandateEntry | null> {
    const res = await this.grpc.invokeContract({
      contract: this.address,
      method: ReceiveName.fromString('kuasa.view'),
      parameter: Parameter.fromBuffer(ab(encodeMandateKey(owner, id))),
    });
    if (res.tag !== 'success' || !res.returnValue) throw new Error(`kuasa.view failed: ${JSON.stringify(res, bigintJson)}`);
    return decodeViewResult(new Uint8Array(ReturnValue.toBuffer(res.returnValue)));
  }

  /** v2: whether this order's receipt is already kept under the mandate (null on v1, which keeps receipts only as events). */
  async hasReceipt(owner: string, id: string, orderHex: string): Promise<boolean | null> {
    const res = await this.grpc.invokeContract({
      contract: this.address,
      method: ReceiveName.fromString('kuasa.receipt'),
      parameter: Parameter.fromBuffer(ab(new Uint8Array([...encodeMandateKey(owner, id), ...Buffer.from(orderHex, 'hex')]))),
    });
    if (res.tag !== 'success' || !res.returnValue) return null;
    return new Uint8Array(ReturnValue.toBuffer(res.returnValue))[0] === 1;
  }

  private async update(method: string, param: Uint8Array, from: Wallet, sponsor?: Wallet, microCcd = 0n) {
    const tx = Transaction.updateContract(
      { amount: CcdAmount.fromMicroCcd(microCcd), address: this.address, receiveName: ReceiveName.fromString(`kuasa.${method}`), message: Parameter.fromBuffer(ab(param)) },
      Energy.create(30_000),
    ) as Transaction.Builder;
    const r = await submit(this.grpc, tx, from, sponsor);
    const s = r.summary.summary;
    if (!s || s.type !== 'accountTransaction' || 'rejectReason' in s) {
      throw new Error(`kuasa.${method} rejected on-chain (tx ${r.hash}): ${JSON.stringify(s, bigintJson)}`);
    }
    return r;
  }

  issue = (p: IssueParams, owner: Wallet, sponsor?: Wallet) => this.update('issue', encodeIssue(p), owner, sponsor);
  revoke = (id: string, reasonHex: string, owner: Wallet, sponsor?: Wallet) => this.update('revoke', encodeRevoke(id, reasonHex), owner, sponsor);
  /** Unsigned revoke, for the owner to sign in their own wallet. */
  revokeTx = (id: string, reasonHex: string) => Transaction.updateContract(
    { amount: CcdAmount.zero(), address: this.address, receiveName: ReceiveName.fromString('kuasa.revoke'), message: Parameter.fromBuffer(ab(encodeRevoke(id, reasonHex))) },
    Energy.create(30_000),
  ) as Transaction.Builder;
  recordReceipt = (owner: string, id: string, orderHex: string, paymentTxHex: string, amount: bigint, recorder: Wallet) =>
    this.update('recordReceipt', encodeReceipt(owner, id, orderHex, paymentTxHex, amount), recorder);
  reportIncident = (owner: string, id: string, evidenceHex: string, reporter: Wallet, sponsor?: Wallet) =>
    this.update('reportIncident', encodeIncident(owner, id, evidenceHex), reporter, sponsor);
}

/** Client for the kuasa-cover contract (policies and claims). */
export class KuasaCover {
  readonly address: ContractAddress.Type;
  constructor(readonly grpc: ConcordiumGRPCClient, index: bigint, subindex = 0n) {
    this.address = ContractAddress.create(index, subindex);
  }

  private async invoke(method: string, param: Uint8Array) {
    const res = await this.grpc.invokeContract({
      contract: this.address,
      method: ReceiveName.fromString(`kuasa_cover.${method}`),
      parameter: Parameter.fromBuffer(ab(param)),
    });
    if (res.tag !== 'success' || !res.returnValue) throw new Error(`kuasa_cover.${method} failed: ${JSON.stringify(res, bigintJson)}`);
    return new Uint8Array(ReturnValue.toBuffer(res.returnValue));
  }

  policy = async (id: bigint) => decodePolicy(await this.invoke('policy', encodeU64(id)));
  claim = async (id: bigint) => decodeClaim(await this.invoke('claim', encodeU64(id)));
  coverOf = async (payer: string, order?: string): Promise<CoverView> => decodeCoverView(await this.invoke('coverOf', encodeCoverQuery(payer, order)));
  claimsAuthorized = async (id: bigint) => (await this.invoke('claimsAuthorized', encodeU64(id)))[0] === 1;
  /** v2: the published automation rules (null on a v1 contract, which has none). */
  rules = async (): Promise<{ autoPayLimit: bigint; objectionWindowMs: number } | null> => {
    try {
      const b = await this.invoke('rules', new Uint8Array());
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return { autoPayLimit: v.getBigUint64(0, true), objectionWindowMs: Number(v.getBigUint64(8, true)) };
    } catch { return null; }
  };

  private async update(method: string, param: Uint8Array, from: Wallet, sponsor?: Wallet, microCcd = 0n) {
    const tx = Transaction.updateContract(
      { amount: CcdAmount.fromMicroCcd(microCcd), address: this.address, receiveName: ReceiveName.fromString(`kuasa_cover.${method}`), message: Parameter.fromBuffer(ab(param)) },
      Energy.create(60_000),
    ) as Transaction.Builder;
    const r = await submit(this.grpc, tx, from, sponsor);
    const s = r.summary.summary;
    if (!s || s.type !== 'accountTransaction' || 'rejectReason' in s) {
      throw new Error(`kuasa_cover.${method} rejected on-chain (tx ${r.hash}): ${JSON.stringify(s, bigintJson)}`);
    }
    return r;
  }

  issuePolicy = (p: IssuePolicyParams, operator: Wallet) => this.update('issuePolicy', encodeIssuePolicy(p), operator);
  fileClaim = (p: { policyId: bigint; kind: ClaimKind; amount: bigint; evidence: string; orders: string[] }, claimant: Wallet, sponsor?: Wallet) =>
    this.update('fileClaim', encodeFileClaim(p), claimant, sponsor);
  assess = (claimId: bigint, ok: boolean, reasonHex: string, operator: Wallet) => this.update('assessClaim', encodeAssess(claimId, ok, reasonHex), operator);
  decide = (claimId: bigint, approve: boolean, operator: Wallet) => this.update('decideClaim', encodeDecide(claimId, approve), operator);
  recordPayout = (claimId: bigint, payoutTx: string, amount: bigint, operator: Wallet) => this.update('recordPayout', encodePayout(claimId, payoutTx, amount), operator);
  markFraud = (claimId: bigint, disclosureHex: string, operator: Wallet) => this.update('markFraud', encodeFraud(claimId, disclosureHex), operator);
  cancelPolicy = (policyId: bigint, holder: Wallet) => this.update('cancelPolicy', encodeU64(policyId), holder);
  /** v2: automatic approval, accepted by the contract only within its published rules. */
  autoApprove = (claimId: bigint, operator: Wallet) => this.update('autoApprove', encodeU64(claimId), operator);
  /** A party to the claim objects during the objection window (v3: locking `bondMicroCcd`). */
  objectClaim = (claimId: bigint, party: Wallet, bondMicroCcd = 0n) => this.update('objectClaim', encodeU64(claimId), party, undefined, bondMicroCcd);
  /** v3: the operator files a detected duplicate-order claim for the agent (parametric). */
  fileClaimFor = (p: { policyId: bigint; kind: ClaimKind; amount: bigint; evidence: string; orders: string[] }, operator: Wallet) => this.update('fileClaimFor', encodeFileClaim(p), operator);
  /** v6: anyone files a duplicate payment (two receipts on registry v2); the contract checks and assesses it itself. */
  fileParametric = (policyId: bigint, orderA: string, orderB: string, by: Wallet) =>
    this.update('fileParametric', new Uint8Array([...encodeU64(policyId), ...Buffer.from(orderA, 'hex'), ...Buffer.from(orderB, 'hex')]), by);
  /** v6: after the objection window anyone approves a parametric claim; whoever filed it is paid the keeper bounty. */
  finalizeParametric = (claimId: bigint, by: Wallet) => this.update('finalizeParametric', encodeU64(claimId), by);
  /** v6, operator: list a recorder whose receipts count for parametric claims. */
  setMerchant = (account: string, listed: boolean, operator: Wallet) => this.update('setMerchant', new Uint8Array([...encodeAccount(account), listed ? 1 : 0]), operator);
  /** v6, operator: the bounty per approved parametric claim. */
  setBounty = (perClaimMicroCcd: bigint, operator: Wallet) => this.update('setBounty', encodeU64(perClaimMicroCcd), operator);
  /** v6: anyone adds CCD to the keeper bounty pool. */
  fundBounty = (microCcd: bigint, by: Wallet) => this.update('fundBounty', new Uint8Array(), by, undefined, microCcd);
  /** v6: the keeper bounty (null before v6). */
  bounty = async () => {
    try { const b = await this.invoke('bounty', new Uint8Array()); const v = new DataView(b.buffer, b.byteOffset, 16); return { perClaim: v.getBigUint64(0, true), pool: v.getBigUint64(8, true) }; } catch { return null; }
  };
  /** v7, operator: list (or delist) an oracle account whose attested events become claims. */
  setOracle = (account: string, listed: boolean, operator: Wallet) => this.update('setOracle', new Uint8Array([...encodeAccount(account), listed ? 1 : 0]), operator);
  /** v7: whether an account is a listed oracle (null before v7). */
  isOracle = async (account: string) => { try { return (await this.invoke('isOracle', encodeAccount(account)))[0] === 1; } catch { return null; } };
  /** v7, a listed oracle: a claim for an attested event (event id and attestation sha256 as hex, `atMs` inside the policy). */
  fileOracle = (p: { policyId: bigint; amount: bigint; event: string; atMs: number; evidence: string }, oracle: Wallet) =>
    this.update('fileOracle', new Uint8Array([...encodeU64(p.policyId), ...encodeU64(p.amount), ...Buffer.from(p.event, 'hex'), ...encodeU64(BigInt(p.atMs)), ...Buffer.from(p.evidence, 'hex')]), oracle);
  /** v7, operator: commit and reveal phase lengths and quorum (basis points of the reserves total). */
  setVoteRules = (commitMs: number, revealMs: number, quorumBps: number, operator: Wallet) => {
    const b = new Uint8Array(18), v = new DataView(b.buffer);
    v.setBigUint64(0, BigInt(commitMs), true); v.setBigUint64(8, BigInt(revealMs), true); v.setUint16(16, quorumBps, true);
    return this.update('setVoteRules', b, operator);
  };
  /** v7: anyone opens the stakers' vote on a claim the escalation game could not end. */
  startVote = (claimId: bigint, by: Wallet) => this.update('startVote', encodeU64(claimId), by);
  /** v7: a capital provider's sealed vote: sha256(approve byte ‖ salt ‖ its account bytes), as hex. */
  commitVote = (claimId: bigint, commitmentHex: string, voter: Wallet) => this.update('commitVote', new Uint8Array([...encodeU64(claimId), ...Buffer.from(commitmentHex, 'hex')]), voter);
  /** v7: reveal with the voter's inclusion proof from GET /reserves/<account> (the contract checks it against the vote's root). */
  revealVote = (p: { claimId: bigint; approve: boolean; saltHex: string; balance: bigint; path: { hash: string; sum: bigint | string; left: boolean }[] }, voter: Wallet) => {
    const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, p.path.length, true);
    return this.update('revealVote', new Uint8Array([...encodeU64(p.claimId), p.approve ? 1 : 0, ...Buffer.from(p.saltHex, 'hex'), ...encodeU64(p.balance), ...len,
      ...p.path.flatMap((s) => [...Buffer.from(s.hash, 'hex'), ...encodeU64(BigInt(s.sum)), s.left ? 1 : 0])]), voter);
  };
  /** v7: anyone resolves a vote after its reveal phase. */
  resolveVote = (claimId: bigint, by: Wallet) => this.update('resolveVote', encodeU64(claimId), by);
  /** v7: a claim's vote (null if none, undefined before v7). */
  vote = async (claimId: bigint) => {
    let b: Uint8Array;
    try { b = await this.invoke('vote', encodeU64(claimId)); } catch { return undefined; }
    if (b[0] === 0) return null;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { root: Buffer.from(b.subarray(1, 33)).toString('hex'), total: v.getBigUint64(33, true), commitEnd: Number(v.getBigUint64(41, true)), revealEnd: Number(v.getBigUint64(49, true)),
      quorumBps: v.getUint16(57, true), yes: v.getBigUint64(59, true), no: v.getBigUint64(67, true), resolved: b[75] === 1, decided: b[76] === 1 };
  };
  /** v7: the commitment a voter seals (approve byte ‖ salt ‖ account bytes). */
  static voteCommitment = (approve: boolean, saltHex: string, account: string) =>
    createHash('sha256').update(Buffer.concat([Buffer.from([approve ? 1 : 0]), Buffer.from(saltHex, 'hex'), Buffer.from(encodeAccount(account))])).digest('hex');
  /** v8, operator: k of n oracles must attest one event. */
  setOracleThreshold = (k: number, operator: Wallet) => this.update('configure', new Uint8Array([0, k]), operator);
  /** v8, operator: the Ed25519 key a listed recorder signs carts and deliveries with (32 bytes hex). */
  setMerchantKey = (merchant: string, publicKeyHex: string, operator: Wallet) => this.update('configure', new Uint8Array([1, ...encodeAccount(merchant), ...Buffer.from(publicKeyHex, 'hex')]), operator);
  /** v8: anyone files a wrong-item claim with the shop's signed cart and delivery (each: sku sha256 hex, signature hex). */
  fileWrongItem = (p: { policyId: bigint; order: string; cart: { sku: string; signature: string }; delivery: { sku: string; signature: string } }, by: Wallet) =>
    this.update('fileWrongItem', new Uint8Array([...encodeU64(p.policyId), ...Buffer.from(p.order, 'hex'), ...Buffer.from(p.cart.sku, 'hex'), ...Buffer.from(p.cart.signature, 'hex'), ...Buffer.from(p.delivery.sku, 'hex'), ...Buffer.from(p.delivery.signature, 'hex')]), by);
  /** v8: the reason the contract writes on a wrong-item claim it checked itself. */
  static WRONG_ITEM_REASON = Buffer.from('kuasa-cover-v8:parametric-WI10:1').toString('hex');
  /** v7: an oracle claim carries its one event as its only order, and the contract's oracle reason when assessed. */
  static ORACLE_REASON = Buffer.from('kuasa-cover-v7:oracle-attested:1').toString('hex');
  /** v6: a claim filed by fileParametric carries its first order as its evidence hash (a JSON evidence hash never equals an order). */
  static isParametric = (c: { kind: string; orders: string[]; evidence: string }) => c.kind === 'AgentMistake' && c.orders.length === 2 && c.evidence === c.orders[0];
  /** v3: a policy's own terms, set once by the operator; stricter values win. */
  setTerms = (policyId: bigint, t: PolicyTerms, operator: Wallet) => this.update('setTerms', encodeSetTerms(policyId, t), operator);
  terms = async (policyId: bigint) => decodeTerms(await this.invoke('terms', encodeU64(policyId)));
  /** v3: CCD an objector must lock (null on v1/v2). */
  objectionBond = async (): Promise<bigint | null> => { try { const b = await this.invoke('bondRules', new Uint8Array()); return new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true); } catch { return null; } };
  postBond = (payer: string, microCcd: bigint, poster: Wallet) => this.update('postBond', encodeAccount(payer), poster, undefined, microCcd);
  withdrawBond = (payer: string, poster: Wallet) => this.update('withdrawBond', encodeAccount(payer), poster);
  bondOf = async (payer: string) => { try { return decodeBond(await this.invoke('bondOf', encodeAccount(payer))); } catch { return null; } };
  /** v5: the claimant side answers a standing objection, locking `bondMicroCcd` (at least `nextBond`). */
  counterObject = (claimId: bigint, party: Wallet, bondMicroCcd: bigint) => this.update('counterObject', encodeU64(claimId), party, undefined, bondMicroCcd);
  /** v4+: micro-CCD the next objection (v5: or counter-objection) on this claim must lock. */
  nextBond = async (claimId: bigint) => { const b = await this.invoke('objectionBondFor', encodeU64(claimId)); return new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true); };
  /** v5: escalation parameters (null before v5). */
  escalationRules = async () => {
    try {
      const b = await this.invoke('escalationRules', new Uint8Array());
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return { version: v.getUint32(0, true), baseBond: v.getBigUint64(4, true), multiplier: v.getUint32(12, true), maxRounds: v.getUint32(16, true), maxMoves: v.getUint32(20, true), timeoutMs: Number(v.getBigUint64(24, true)) };
    } catch { return null; }
  };
  /** v5.1, operator: anchors the proof-of-reserves root (Merkle-sum of provider balances). */
  anchorReserves = (rootHex: string, sum: bigint, leaves: number, operator: Wallet) => {
    const b = new Uint8Array(44);
    b.set(Buffer.from(rootHex, 'hex').subarray(0, 32), 0);
    const v = new DataView(b.buffer);
    v.setBigUint64(32, sum, true);
    v.setUint32(40, leaves, true);
    return this.update('anchorReserves', b, operator);
  };
  /** v5.1: the latest anchor; null if none yet, undefined on a contract without anchors (before v5.1). */
  reservesAnchor = async () => {
    let b: Uint8Array;
    try { b = await this.invoke('reserves', new Uint8Array()); } catch { return undefined; }
    if (b[0] === 0) return null;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { root: Buffer.from(b.subarray(1, 33)).toString('hex'), sum: v.getBigUint64(33, true), leaves: v.getUint32(41, true), at: Number(v.getBigUint64(45, true)) };
  };
  /** v5: a claim's escalation state (null before its first objection). */
  dispute = async (claimId: bigint) => {
    const b = await this.invoke('dispute', encodeU64(claimId));
    if (b[0] === 0) return null;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { round: v.getUint32(1, true), moves: v.getUint32(5, true), lastBond: v.getBigUint64(9, true), standing: b[17] === 1, counteredAt: b[18] === 1 ? Number(v.getBigUint64(19, true)) : null };
  };

  /** issuePolicy / fileClaim ids: the first u64 of the PolicyIssued (tag 0) / ClaimFiled (tag 1) event. */
  static idFromEvents(summary: unknown, index: bigint): bigint | null {
    for (const e of contractEvents(summary, index)) {
      if (e[0] === 0 || e[0] === 1) return new DataView(e.buffer, e.byteOffset + 1, 8).getBigUint64(0, true);
    }
    return null;
  }
}

/** Raw event logs emitted by contract <index,*> in a finalized transaction summary. */
export function contractEvents(summary: unknown, index: bigint): Uint8Array[] {
  const s = (summary as { summary?: { events?: unknown[] } })?.summary ?? (summary as { events?: unknown[] });
  const out: Uint8Array[] = [];
  for (const ev of (s?.events ?? []) as { tag?: string; address?: { index: bigint }; events?: ContractEvent.Type[] }[]) {
    // events logged before the contract sends CCD sit in the 'Interrupted' element of the trace, the rest in 'Updated'
    if ((ev.tag === 'Updated' || ev.tag === 'Interrupted') && ev.address?.index === index) out.push(...(ev.events ?? []).map((x) => ContractEvent.toBuffer(x)));
  }
  return out;
}

/** kuasa-registry events in a finalized transaction, with the block time (ms). */
export async function registryEventsOfTx(grpc: ConcordiumGRPCClient, txHash: string, registryIndex: bigint): Promise<{ at: number; events: RegistryEvent[]; sender?: string } | null> {
  const st = await grpc.getBlockItemStatus(TransactionHash.fromHexString(txHash)).catch(() => null);
  if (!st || st.status !== 'finalized' || !st.outcome) return null;
  const info = await grpc.getBlockInfo(st.outcome.blockHash);
  const events = contractEvents(st.outcome.summary, registryIndex).map(decodeRegistryEvent).filter((e): e is RegistryEvent => e !== null);
  const sender = (st.outcome.summary as { sender?: { address?: string } | string }).sender;
  return { at: info.blockSlotTime.getTime(), events, sender: typeof sender === 'string' ? sender : sender?.address };
}

/** Last finalized block height. */
export const finalizedHeight = async (grpc: ConcordiumGRPCClient) => (await grpc.getConsensusStatus()).lastFinalizedBlockHeight;

export type VoteEvent =
  | { type: 'VoteRevealed'; claimId: bigint; by: string; approve: boolean; weight: bigint }
  | { type: 'VoteResolved'; claimId: bigint; yes: bigint; no: bigint; decided: boolean; approve: boolean };
/** kuasa-cover v7 vote events (tags 23, 24); null for any other event. */
export function decodeVoteEvent(b: Uint8Array): VoteEvent | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b[0] === 23 && b.length >= 50) return { type: 'VoteRevealed', claimId: v.getBigUint64(1, true), by: AccountAddress.fromBuffer(b.slice(9, 41).buffer).address, approve: b[41] === 1, weight: v.getBigUint64(42, true) };
  if (b[0] === 24 && b.length >= 27) return { type: 'VoteResolved', claimId: v.getBigUint64(1, true), yes: v.getBigUint64(9, true), no: v.getBigUint64(17, true), decided: b[25] === 1, approve: b[26] === 1 };
  return null;
}
/** The vote events a cover contract logged in the finalized block at `height`. */
export async function voteEventsAt(grpc: ConcordiumGRPCClient, height: bigint, coverIndex: bigint): Promise<VoteEvent[]> {
  const [block] = await grpc.getBlocksAtHeight(height);
  if (!block) return [];
  const out: VoteEvent[] = [];
  for await (const item of grpc.getBlockTransactionEvents(block)) for (const e of contractEvents(item, coverIndex)) { const d = decodeVoteEvent(e); if (d) out.push(d); }
  return out;
}

/** Every kuasa-registry Receipt recorded in the finalized block at `height`, with its transaction and block time. */
/** Also hands every kuasa-cover v7 vote event of `votes.cover` in that block to `votes.on` (one block read for both). */
export async function registryReceiptsAt(grpc: ConcordiumGRPCClient, height: bigint, registryIndex: bigint, votes?: { cover: bigint; on: (e: VoteEvent) => void }) {
  const out: { owner: string; mandateId: string; order: string; paymentTx: string; amount: bigint; at: number; receiptTx: string; sender?: string }[] = [];
  const [block] = await grpc.getBlocksAtHeight(height);
  if (!block) return out;
  let at: number | undefined;
  for await (const item of grpc.getBlockTransactionEvents(block)) {
    if (votes) for (const e of contractEvents(item, votes.cover)) { const d = decodeVoteEvent(e); if (d) votes.on(d); }
    const evs = contractEvents(item, registryIndex).map(decodeRegistryEvent);
    for (const ev of evs) {
      if (ev?.type !== 'Receipt') continue;
      at ??= (await grpc.getBlockInfo(block)).blockSlotTime.getTime();
      const sender = (item as { sender?: { address?: string } }).sender?.address;
      out.push({ owner: ev.owner, mandateId: ev.id, order: ev.order, paymentTx: ev.paymentTx, amount: ev.amount, at, receiptTx: TransactionHash.toHexString((item as { hash: TransactionHash.Type }).hash), sender });
    }
  }
  return out;
}

/** The first kuasa-cover instance; its claim records keep un-namespaced CIS-8004 keys. */
export const COVER_V1 = 13066n;
/** CIS-8004 metadata key for a claim record (decision, attest) on a given cover contract. */
export const claimKey = (kind: 'decision' | 'attest', cover: bigint | string, claimId: bigint | string) =>
  BigInt(cover) === COVER_V1 ? `kuasa:${kind}:${claimId}` : `kuasa:${kind}:${cover}:${claimId}`;

/** Concordium's CIS-8004 Agent Registry on testnet. */
export const AGENT_REGISTRY = ContractAddress.create(12802n, 0n);

const lenPrefixed = (b: Uint8Array) => { const out = new Uint8Array(4 + b.length); new DataView(out.buffer).setUint32(0, b.length, true); out.set(b, 4); return out; };
const tokenParam = (tokenHex: string) => { const t = Buffer.from(tokenHex, 'hex'); return Uint8Array.from([t.length, ...t]); };

/** CIS-8004 `setMetadata { token_id, key, value }`. Owner-only; the registry rejects values with quotes or angle brackets. */
export function encodeSetMetadata(tokenHex: string, key: string, value: string): Uint8Array {
  if (/["<>]/.test(value)) throw new Error('metadata value may not contain quotes or angle brackets');
  const enc = new TextEncoder();
  return Uint8Array.from([...tokenParam(tokenHex), ...lenPrefixed(enc.encode(key)), ...lenPrefixed(enc.encode(value))]);
}

/** Unsigned CIS-8004 setMetadata, for the token owner to sign in their own wallet. */
export const cis8004SetMetadataTx = (tokenHex: string, key: string, value: string) => Transaction.updateContract(
  { amount: CcdAmount.zero(), address: AGENT_REGISTRY, receiveName: ReceiveName.fromString('CIS-8004.setMetadata'), message: Parameter.fromBuffer(ab(encodeSetMetadata(tokenHex, key, value))) },
  Energy.create(30_000),
) as Transaction.Builder;

export async function cis8004SetMetadata(grpc: ConcordiumGRPCClient, tokenHex: string, key: string, value: string, owner: Wallet, sponsor?: Wallet) {
  const tx = cis8004SetMetadataTx(tokenHex, key, value);
  const r = await submit(grpc, tx, owner, sponsor);
  const s = r.summary.summary as { transactionType?: string };
  if (s.transactionType === 'failed') throw new Error(`CIS-8004.setMetadata rejected (tx ${r.hash})`);
  return r;
}

/** CIS-8004 `getMetadata { token_id, key } -> Option<Vec<u8>>`, as UTF-8 text. */
export async function cis8004GetMetadata(grpc: ConcordiumGRPCClient, tokenHex: string, key: string): Promise<string | null> {
  const param = Uint8Array.from([...tokenParam(tokenHex), ...lenPrefixed(new TextEncoder().encode(key))]);
  const res = await grpc.invokeContract({ contract: AGENT_REGISTRY, method: ReceiveName.fromString('CIS-8004.getMetadata'), parameter: Parameter.fromBuffer(ab(param)) });
  if (res.tag !== 'success' || !res.returnValue) return null;
  const b = new Uint8Array(ReturnValue.toBuffer(res.returnValue));
  if (b[0] !== 1) return null;
  const n = new DataView(b.buffer, b.byteOffset + 1, 4).getUint32(0, true);
  return new TextDecoder().decode(b.subarray(5, 5 + n));
}
export * from './audit.js';
