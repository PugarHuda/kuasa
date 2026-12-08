/**
 * Settlement oracle (kuasa-cover v7 `fileOracle`). The loss receipts cannot show: an x402 payment reached the
 * chain, but the facilitator answered the seller that settlement failed, so the seller never served it (the
 * agent paid for a wine it never got, 6 Dec). The facilitator is the one party that sees both halves: it
 * records every failed settle that carries a transaction hash; after a grace period the oracle checks the
 * chain, and if that payment is final, from the payer to the seller, it publishes an attestation and files a
 * claim for it on the payer's cover. The contract assesses it; the insurer may only veto inside the window.
 *
 * ponytail: one oracle account, run next to the facilitator. Its ceiling: it attests what its own facilitator
 * answered. A 2-of-3 oracle set (several facilitators, or a watcher of the seller's responses) is the upgrade.
 */
import { createHash } from 'node:crypto';

export type FailedSettle = { tx: string; payer: string; payTo: string; amount: string; asset: string; reason: string; at: number; filed?: string; claim?: string; done?: string };

export type OracleDeps = {
  now(): number;
  /** the oracle's own account (named in every attestation) */
  oracle: string;
  /** a finalized token transfer, or null if there is none; throws when the node cannot tell yet */
  payment(tx: string): Promise<{ from: string; to: string; amount: bigint; at: number } | null>;
  /** the payer's live period policy on a book that takes oracle claims: where to file, or null */
  policyOf(payer: string): Promise<{ book: string; policyId: bigint } | null>;
  file(book: string, p: { policyId: bigint; amount: bigint; event: string; atMs: number; evidence: string }): Promise<{ hash: string; id: bigint | null }>;
  /** makes the attestation public under its sha256 (the claim's evidence): `text` is the exact bytes hashed */
  publish(sha: string, text: string): void;
  save(queue: FailedSettle[]): void;
};

/** How long a failed settle waits before the oracle reads the chain (a late finalization is the case it exists for). */
export const ORACLE_GRACE_MS = 60_000;
/** After this a failed settle is no longer filed (the agent's policy window and memory of it have moved on). */
export const ORACLE_MAX_AGE_MS = 24 * 3_600_000;

export class SettlementOracle {
  constructor(private deps: OracleDeps, readonly queue: FailedSettle[] = []) {}

  /** Call with every settle result: a failure that names a transaction is kept for the oracle. */
  onSettle(r: { success: boolean; transaction?: string; payer?: string; errorReason?: string }, req: { payTo: string; amount: string; asset: string }) {
    if (r.success || !r.transaction || !/^[0-9a-f]{64}$/.test(r.transaction) || !r.payer) return;
    if (this.queue.some((x) => x.tx === r.transaction)) return;
    this.queue.push({ tx: r.transaction, payer: r.payer, payTo: req.payTo, amount: req.amount, asset: req.asset, reason: (r.errorReason ?? 'settle failed').slice(0, 200), at: this.deps.now() });
    this.deps.save(this.queue);
  }

  async sweep() {
    for (const f of this.queue) {
      if (f.done || f.filed) continue;
      const age = this.deps.now() - f.at;
      if (age < ORACLE_GRACE_MS) continue;
      if (age > ORACLE_MAX_AGE_MS) { f.done = 'too old'; continue; }
      let pay;
      try { pay = await this.deps.payment(f.tx); } catch { continue; } // not final yet, or the node is down: next sweep
      if (!pay) { f.done = 'no such payment on-chain: nothing was lost'; continue; }
      if (pay.from !== f.payer || pay.to !== f.payTo || pay.amount < BigInt(f.amount)) { f.done = 'the payment on-chain is not the one that failed'; continue; }
      const where = await this.deps.policyOf(f.payer).catch(() => undefined);
      if (where === undefined) continue;
      if (!where) { f.done = 'the payer has no live cover that takes oracle claims'; continue; }
      const doc = {
        kind: 'kuasa oracle attestation', v: 1, event: 'x402 payment final on-chain, settlement answered failure to the seller',
        payment: f.tx, payer: f.payer, payTo: f.payTo, amount: String(pay.amount), asset: f.asset, settleError: f.reason,
        paidAt: new Date(pay.at).toISOString(), failedAt: new Date(f.at).toISOString(), oracle: this.deps.oracle,
      };
      const text = JSON.stringify(doc, null, 2);
      const sha = createHash('sha256').update(text).digest('hex');
      this.deps.publish(sha, text);
      try {
        const r = await this.deps.file(where.book, { policyId: where.policyId, amount: pay.amount, event: f.tx, atMs: pay.at, evidence: sha });
        Object.assign(f, { filed: r.hash, claim: r.id === null ? undefined : `${where.book}:${r.id}` });
      } catch (e) {
        f.done = `filing refused: ${(e as Error).message.slice(0, 160)}`;
      }
    }
    this.deps.save(this.queue);
  }
}
