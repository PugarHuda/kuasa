import { createHash } from 'node:crypto';

/**
 * Proof of reserves over the capital ledger: a Merkle sum tree (leaf = provider + balance, node =
 * sha256(left, right) with both sums inside the hash, sum = left + right). Publishing the root (hash and
 * total) lets every provider check, with its own inclusion proof, that its balance is counted in the
 * total and that the total is what the pool must hold for its providers. Leaves are sorted by provider.
 * ponytail: provider addresses sit in the leaves in clear (they are public on-chain anyway); a salted
 * leaf is the upgrade if balances should stay private.
 */
export type Entry = { provider: string; balance: bigint };
export type Node = { hash: string; sum: bigint };
export type InclusionProof = { leaf: Entry; path: (Node & { left: boolean })[] };

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const leafOf = (e: Entry): Node => ({ hash: sha(`leaf:${e.provider}:${e.balance}`), sum: e.balance });
const parent = (l: Node, r: Node): Node => ({ hash: sha(`node:${l.hash}:${l.sum}:${r.hash}:${r.sum}`), sum: l.sum + r.sum });

/** Every level of the tree, leaves first; an odd node out moves up unchanged. */
function levels(entries: Entry[]) {
  if (entries.some((e) => e.balance < 0n)) throw new Error('a negative balance cannot be in a sum tree');
  if (new Set(entries.map((e) => e.provider)).size !== entries.length) throw new Error('duplicate provider');
  const sorted = [...entries].sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0));
  const out = [sorted.map(leafOf)];
  while (out.at(-1)!.length > 1) {
    const lv = out.at(-1)!;
    out.push(Array.from({ length: Math.ceil(lv.length / 2) }, (_, i) => (lv[2 * i + 1] ? parent(lv[2 * i], lv[2 * i + 1]) : lv[2 * i])));
  }
  return { sorted, out };
}

/** The root: hash and total of all balances (an empty ledger has the hash of nothing and total 0). */
export function reservesRoot(entries: Entry[]): Node {
  return levels(entries).out.at(-1)![0] ?? { hash: sha('empty'), sum: 0n };
}

export function inclusionProof(entries: Entry[], provider: string): InclusionProof {
  const { sorted, out } = levels(entries);
  let i = sorted.findIndex((e) => e.provider === provider);
  if (i < 0) throw new Error('provider not in the ledger');
  const path: InclusionProof['path'] = [];
  for (const lv of out.slice(0, -1)) {
    const sib = i % 2 ? i - 1 : i + 1;
    if (lv[sib]) path.push({ ...lv[sib], left: sib < i });
    i = Math.floor(i / 2);
  }
  return { leaf: sorted.find((e) => e.provider === provider)!, path };
}

/** Recomputes the root from the leaf and its path; true when hash and total both match. */
export function verifyInclusion(proof: InclusionProof, root: Node) {
  if (proof.leaf.balance < 0n || proof.path.some((n) => n.sum < 0n)) return false;
  const top = proof.path.reduce((n, s) => (s.left ? parent(s, n) : parent(n, s)), leafOf(proof.leaf));
  return top.hash === root.hash && top.sum === root.sum;
}
