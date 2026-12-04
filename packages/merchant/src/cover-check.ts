import { AccountAddress, type AccountInfo, ContractAddress, Parameter, ReceiveName, ReturnValue, type ConcordiumGRPCClient } from '@concordium/web-sdk';
import { challengeStore, INSURED_CHALLENGE_HEADER, INSURED_PROOF_HEADER, verifyInsured } from './insured-proof.js';
import { PAYER_PROOF_HEADERS, verifyPayerProof } from './payer-proof.js';

/**
 * Any seller, one line: refuse agents that are not insured by Kuasa Cover.
 *
 *   app.use('/checkout', requireCover({ grpc, audience: 'https://shop.example' }));
 *
 * The agent sends its payer proof (x-kuasa-payer*, signed with the paying account's key) and the id of
 * its policy (x-kuasa-policy). The check is one standard CIS-2 `balanceOf` on the cover certificate
 * contract: balance 1 means that account holds a live Kuasa Cover certificate. No Kuasa API is called and
 * nothing from Kuasa's servers is trusted. Works in front of an x402 paywall (it runs before the 402).
 *
 * proof: 'web3id' asks instead for a zero-knowledge "insured" proof (insured-proof.ts): the first request gets
 * 401 with a fresh challenge, the agent answers with its presentation; the seller learns only "a market insurer
 * covers this agent past today", not the policy and not the paying account. proof: 'either' accepts both.
 */
export const COVER_HEADER = 'x-kuasa-policy';
/** Kuasa Cover's and Kuasa Re's certificate contracts on testnet: v2 for kuasa-cover v5 (from 4 Dec), v1 for the v3 books (their policies stay live). */
export const KUASA_CERTIFICATES = { kuasaCover: { index: 13251n, subindex: 0n }, kuasaRe: { index: 13252n, subindex: 0n }, kuasaCoverV5: { index: 13242n, subindex: 0n }, kuasaReV5: { index: 13243n, subindex: 0n }, kuasaCoverV3: { index: 13120n, subindex: 0n }, kuasaReV3: { index: 13121n, subindex: 0n } } as const;

type Grpc = Pick<ConcordiumGRPCClient, 'invokeContract'> & { getAccountInfo(a: AccountAddress.Type): Promise<AccountInfo> };

/** CIS-2 BalanceOfQueryParams for one query: TokenIdU64 (length 8 + u64 LE) and Address::Account. */
export function encodeBalanceOf(policyId: bigint, payer: string) {
  return Uint8Array.from([1, 0, 8, ...new Uint8Array(new BigUint64Array([policyId]).buffer), 0, ...AccountAddress.fromBase58(payer).decodedAddress]);
}

/** True if `payer` holds certificate `policyId` (a live policy) on any of the given certificate contracts. */
export async function hasCover(grpc: Pick<Grpc, 'invokeContract'>, payer: string, policyId: bigint, certificates: readonly { index: bigint; subindex: bigint }[] = Object.values(KUASA_CERTIFICATES)) {
  if (policyId < 0n || policyId >= 1n << 63n) return false; // ids with the top bit are tranche shares (certificate v2), never cover
  const param = encodeBalanceOf(policyId, payer);
  for (const c of certificates) {
    const r = await grpc.invokeContract({ contract: ContractAddress.create(c.index, c.subindex), method: ReceiveName.fromString('kuasa_certificate.balanceOf'), parameter: Parameter.fromBuffer(param.slice().buffer as ArrayBuffer) });
    // response: u16 count, then each amount as LEB128 (0 or 1 for a certificate)
    if (r.tag === 'success' && r.returnValue && new Uint8Array(ReturnValue.toBuffer(r.returnValue))[2] === 1) return true;
  }
  return false;
}

type Req = { headers: Record<string, string | string[] | undefined>; kuasaCover?: { payer: string; policyId: bigint } | { zkInsured: true } };
type Res = { statusCode: number; setHeader(k: string, v: string): unknown; end(body?: string): unknown };

export function requireCover(opts: {
  grpc: Grpc;
  /** This service's origin(s): the payer proof must be addressed to it. */
  audience: string | string[];
  certificates?: readonly { index: bigint; subindex: bigint }[];
  /** Cache a positive answer this long (default 60 s); a policy that ends is refused after at most that. */
  cacheMs?: number;
  now?: () => number;
  proof?: 'certificate' | 'web3id' | 'either';
}) {
  const mode = opts.proof ?? 'certificate';
  const challenges = challengeStore(undefined, opts.now);
  const cache = new Map<string, number>(); // `${payer}:${policy}` -> checked at
  const ttl = opts.cacheMs ?? 60_000;
  const now = opts.now ?? Date.now;
  return async (req: Req, res: Res, next: (e?: unknown) => void) => {
    const header = (n: string) => { const v = req.headers[n]; return Array.isArray(v) ? v[0] : v; };
    const refuse = (code: number, error: string) => {
      res.statusCode = code;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error, cover: 'https://kuasa-explorer.vercel.app/a2a (skill: quote)', headers: [COVER_HEADER, ...Object.values(PAYER_PROOF_HEADERS)] }));
    };
    try {
      if (mode !== 'certificate') {
        const zk = header(INSURED_PROOF_HEADER);
        const challenge = header(INSURED_CHALLENGE_HEADER) ?? '';
        if (zk) {
          if (!challenges.take(challenge)) return refuse(401, 'challenge unknown, used or expired: ask again');
          const r = await verifyInsured(opts.grpc as never, Buffer.from(zk, 'base64url').toString('utf8'), challenge).catch((e: Error) => ({ valid: false as const, error: e.message.slice(0, 200) }));
          if (!r.valid) return refuse(403, `insured proof not valid: ${JSON.stringify({ ...r, proven: undefined })}`);
          req.kuasaCover = { zkInsured: true };
          return next();
        }
        if (mode === 'web3id' || !header(PAYER_PROOF_HEADERS.payer)) {
          const c = challenges.issue();
          res.setHeader(INSURED_CHALLENGE_HEADER, c);
          res.statusCode = 401;
          res.setHeader('content-type', 'application/json');
          return res.end(JSON.stringify({ error: 'prove you are insured: answer this challenge with your "insured" Web3 ID presentation', challenge: c, headers: [INSURED_PROOF_HEADER, INSURED_CHALLENGE_HEADER], credential: 'https://kuasa-live.onrender.com/credential/issue' }));
        }
      }
      const payer = header(PAYER_PROOF_HEADERS.payer);
      const policy = header(COVER_HEADER);
      if (!payer || !policy || !/^\d{1,19}$/.test(policy)) return refuse(403, 'this seller only serves agents insured by Kuasa Cover: send the payer proof and x-kuasa-policy');
      const key = `${payer}:${policy}`;
      // the proof is checked on every request (it proves who is asking); only the on-chain answer is cached
      if (!(await verifyPayerProof({ header, payer, audience: opts.audience, now: now(), accountInfo: (a) => opts.grpc.getAccountInfo(a) }))) return refuse(403, 'payer proof missing or invalid');
      if (now() - (cache.get(key) ?? -Infinity) > ttl) {
        if (!(await hasCover(opts.grpc, payer, BigInt(policy), opts.certificates))) { cache.delete(key); return refuse(403, `no live Kuasa Cover certificate ${policy} held by ${payer}`); }
        if (cache.size > 10_000) cache.clear(); // ponytail: bounded by clearing, an LRU if sellers see that many agents
        cache.set(key, now());
      }
      req.kuasaCover = { payer, policyId: BigInt(policy) };
      next();
    } catch (e) { next(e); }
  };
}
