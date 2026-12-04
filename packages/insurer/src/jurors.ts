import { createHash } from 'node:crypto';

/**
 * Kleros-style juror draw: n distinct jurors, each draw picking a candidate with probability proportional
 * to its stake among those not yet drawn, from a public seed (draw i uses sha256(seed + ":" + counter)),
 * so anyone can replay the draw. Candidates with no stake are never drawn; fewer than n staked candidates
 * draws them all. Candidates are ordered by id first, so the caller's order does not matter.
 * ponytail: a 256-bit hash reduced mod the total stake (bias ~ total / 2^256, nil for any real stake).
 */
export function drawJurors(candidates: { id: string; stake: bigint }[], n: number, seed: string) {
  const pool = candidates.filter((c) => c.stake > 0n).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (new Set(pool.map((c) => c.id)).size !== pool.length) throw new Error('duplicate juror candidate');
  const drawn: string[] = [];
  for (let counter = 0; drawn.length < n && pool.length; counter++) {
    const total = pool.reduce((a, c) => a + c.stake, 0n);
    let x = BigInt('0x' + createHash('sha256').update(`${seed}:${counter}`).digest('hex')) % total;
    const i = pool.findIndex((c) => (x -= c.stake) < 0n);
    drawn.push(pool.splice(i, 1)[0].id);
  }
  return drawn;
}
