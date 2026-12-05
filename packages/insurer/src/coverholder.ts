/**
 * Coverholders (Lloyd's delegated authority): a partner, such as a marketplace, binds this insurer's cover at its
 * own checkout by signing the same binding terms as GET /price with its own Ed25519 key, within the authority the
 * insurer granted it in coverholders.json: which merchants, the largest order, the aggregate limit, a premium floor,
 * until when. It earns a commission on the premiums it writes.
 */
export type Coverholder = { name: string; label: string; insurer: string; publicKey: string; merchants?: string[]; maxOrder: string; aggregate: string; minRateBps: number; commissionBps: number; until: string; /** where its commission is paid */ payTo?: string };

/** Why this coverholder may not bind this order now (bound: limits it has already bound), or null when it is inside its authority. */
export function outsideAuthority(c: Coverholder, t: { merchant?: string; amount: string; premium: string }, bound: bigint, now: number): string | null {
  const amount = BigInt(t.amount);
  if (now > Date.parse(c.until)) return 'its authority has expired';
  if (c.merchants && !c.merchants.includes(t.merchant ?? '')) return 'merchant outside its authority';
  if (amount > BigInt(c.maxOrder)) return `order above its ${Number(c.maxOrder) / 1e6} EUDemo authority`;
  if (BigInt(t.premium) * 10_000n < amount * BigInt(c.minRateBps)) return `premium under the insurer's floor (${c.minRateBps / 100}% of the order)`;
  if (bound + amount > BigInt(c.aggregate)) return 'aggregate limit of its authority reached';
  return null;
}
