/** Read-only Kuasa Cover data straight from Concordium testnet over gRPC-web (browser and Node). */
import { AccountAddress, ConcordiumGRPCWebClient, ContractAddress, Parameter, ReceiveName, ReturnValue } from '@concordium/web-sdk';
import { decodeClaim, decodeCoverView, decodeMarketInsurers, decodePolicy, encodeCoverQuery, encodeU64, type Claim, type Policy } from '@kuasa/core';
import { experienceBps, solvency } from '@kuasa/cover';

/** kuasa-cover instances, oldest first: v1 (history) and v2 (current, automation rules on-chain). */
export const COVER_V1 = 13066n;
/** Every kuasa-cover book, oldest first; the last is the current one: v1 (history), v2, v3. */
/** The market: other insurers, each its own instance of the same kuasa-cover v3 module with its own pool. */
/** older: the insurer's books before kuasa-cover v5 (still read: their policies stay live until they end) */
export const MARKET = [{ name: 'Kuasa Re', cover: 13321n, older: [13316n, 13311n, 13306n, 13300n, 13250n, 13241n, 13108n], pool: '3QLQkD8ZK4NDKEgQmxrwXkESkw3wwztrtF1sjjbYkGpHEsFcLo', token: [0x6b, 0x05, 0, 0, 0, 0, 0, 0] }];
export const COVERS = [COVER_V1, 13100n, 13105n, 13108n, 13240n, 13241n, 13249n, 13250n, 13299n, 13300n, 13305n, 13306n, 13310n, 13311n, 13315n, 13316n, 13320n, ...MARKET.map((m) => m.cover)];
/** Kuasa Cover's current book (its claim decisions are published on its CIS-8004 entry). */
export const CURRENT = 13320n;
/** v1 claim records keep un-namespaced CIS-8004 keys; later contracts namespace them (same rule as @kuasa/chain claimKey). */
export const claimKey = (kind: 'decision' | 'attest', cover: bigint, id: number | bigint) =>
  cover === COVER_V1 ? `kuasa:${kind}:${id}` : `kuasa:${kind}:${cover}:${id}`;
export const POOL = '3z1Xbe1xvT256jjptnBBPNQzESMM3xv8CYV45gEDu4PnkLmBut';
/**
 * The public node rate-limits busy IPs with HTTP 429, which a browser sees as a failed fetch (no CORS
 * header on the error): retry those with backoff, like the services do (@kuasa/chain withRetry).
 */
function withRetry<T extends object>(client: T, delays = [800, 1_600, 3_200, 6_400, 12_800, 20_000]): T {
  // the same refusal reads differently per browser: Chrome "Failed to fetch", Firefox "NetworkError…", Safari "Load failed"
  const transient = (e: unknown) => /429|UNAVAILABLE|RESOURCE_EXHAUSTED|Failed to fetch|NetworkError|ERR_FAILED|Load failed|access control/i.test(`${(e as { code?: string })?.code ?? ''} ${(e as Error)?.message ?? ''}`);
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
              if (i >= delays.length || !transient(e)) throw e;
              await new Promise((r) => setTimeout(r, delays[i] * (0.75 + Math.random() / 2)));
              p = v.apply(receiver, args);
            }
          }
        })();
      };
    },
  });
}
const grpc = withRetry(new ConcordiumGRPCWebClient('https://grpc.testnet.concordium.com', 20000));

export async function viewCover(method: string, param: Uint8Array, cover = CURRENT) {
  const r = await grpc.invokeContract({ contract: ContractAddress.create(cover, 0n), method: ReceiveName.fromString(`kuasa_cover.${method}`), parameter: Parameter.fromBuffer(param.slice().buffer as ArrayBuffer) });
  if (r.tag !== 'success' || !r.returnValue) throw new Error(`${method} failed`);
  return new Uint8Array(ReturnValue.toBuffer(r.returnValue));
}

async function all<T>(read: (id: bigint) => Promise<T | null>) {
  const out: T[] = [];
  for (let i = 0n; ; i++) { const x = await read(i); if (!x) break; out.push(x); }
  return out;
}

async function scanBook(cover: bigint) {
  const [policies, claims] = await Promise.all([
    all((id) => viewCover('policy', encodeU64(id), cover).then(decodePolicy)) as Promise<Policy[]>,
    all((id) => viewCover('claim', encodeU64(id), cover).then(decodeClaim)) as Promise<Claim[]>,
  ]);
  return { cover, policies, claims };
}

/** Every book (ids are per contract), plus flat lists with a {cover, id} ref per row. The pool is shared. */
export async function scan(parallel = false, onBook?: (partial: ReturnType<typeof flatten>, done: number) => void) {
  // one book at a time, newest first: all of them at once (34 parallel readers) is what makes the public node
  // refuse, and the live book is what a visitor wants to see first
  const books: Awaited<ReturnType<typeof scanBook>>[] = [];
  if (parallel) books.push(...await Promise.all(COVERS.map(scanBook))); // server side (A2A): no browser CORS refusals
  else for (const c of [...COVERS].sort((a, b) => (a === CURRENT ? -1 : b === CURRENT ? 1 : Number(b - a)))) {
    books.push(await scanBook(c));
    onBook?.(flatten(books), books.length);
  }
  return flatten(books);
}
/** Books back in contract order (oldest first), with flat lists and a {cover, id} ref per row. */
function flatten(unordered: Awaited<ReturnType<typeof scanBook>>[]) {
  const books = COVERS.map((c) => unordered.find((b) => b.cover === c)).filter((b): b is NonNullable<typeof b> => !!b);
  return {
    books,
    policies: books.flatMap((b) => b.policies),
    claims: books.flatMap((b) => b.claims),
    policyRefs: books.flatMap((b) => b.policies.map((_, id) => ({ cover: b.cover, id }))),
    claimRefs: books.flatMap((b) => b.claims.map((_, id) => ({ cover: b.cover, id }))),
  };
}

export async function eudemoOf(account: string) {
  const info = await grpc.getAccountInfo(AccountAddress.fromBase58(account));
  const t = (info as unknown as { accountTokens?: { id: unknown; state: { balance: { value: bigint | string } } }[] }).accountTokens?.find((x) => String(x.id) === 'EUDemo');
  return t ? BigInt(t.state.balance.value) : 0n;
}
/** Every insurer's pool on the market together: the exposure read from all books is owed by all of them. */
export async function poolBalance() {
  const all = await Promise.all([POOL, ...MARKET.map((m) => m.pool)].map(eudemoOf));
  return all.reduce((a, b) => a + b, 0n);
}

export async function solvencyNow(s?: Awaited<ReturnType<typeof scan>>) {
  const { policies, claims } = s ?? (await scan());
  return solvency({ pool: await poolBalance(), now: Date.now(), policies, claims: claims.map((c) => ({ status: c.status.tag })) });
}

export async function riskOf(payer: string) {
  AccountAddress.fromBase58(payer); // throws on a bad address
  const { books } = await scan();
  const paidClaims = books.reduce((n, b) => n + b.claims.filter((c) => c.status.tag === 'Paid' && b.policies[Number(c.policyId)]?.agentPayer === payer).length, 0);
  return { payer, paidClaims, premiumMultiplier: Number(experienceBps(paidClaims, paidClaims)) / 10_000, source: COVERS.map((c) => `kuasa-cover <${c},0>`).join(' + ') };
}

export async function coverOf(payer: string, cover = CURRENT) {
  AccountAddress.fromBase58(payer);
  return decodeCoverView(await viewCover('coverOf', encodeCoverQuery(payer), cover));
}

const REGISTRY = ContractAddress.create(12802n, 0n);
const INSURER_TOKEN = [0x22, 0x05, 0, 0, 0, 0, 0, 0]; // the insurer's own CIS-8004 agent token
const lenPrefixed = (b: Uint8Array) => { const out = new Uint8Array(4 + b.length); new DataView(out.buffer).setUint32(0, b.length, true); out.set(b, 4); return out; };

async function metadata(token: number[], key: string) {
  const param = Uint8Array.from([token.length, ...token, ...lenPrefixed(new TextEncoder().encode(key))]);
  const r = await grpc.invokeContract({ contract: REGISTRY, method: ReceiveName.fromString('CIS-8004.getMetadata'), parameter: Parameter.fromBuffer(param.buffer as ArrayBuffer) });
  if (r.tag !== 'success' || !r.returnValue) return null;
  const b = new Uint8Array(ReturnValue.toBuffer(r.returnValue));
  if (b[0] !== 1) return null;
  const n = new DataView(b.buffer, b.byteOffset + 1, 4).getUint32(0, true);
  return new TextDecoder().decode(b.subarray(5, 5 + n));
}
const fields = (v: string | null) => (v ? Object.fromEntries(v.split(';').map((kv) => kv.split('=') as [string, string])) : null);

/** The insurer publishes each claim decision on its CIS-8004 entry: by=auto|human;verdict=...;paid=... */
/** kuasa-certificate per cover contract: a CIS-2 token per policy, balance read live from the cover. */
export const CERTIFICATES: Record<string, bigint> = { '13105': 13120n, '13108': 13121n, '13240': 13242n, '13241': 13243n, '13249': 13251n, '13250': 13252n, '13299': 13301n, '13300': 13302n, '13305': 13307n, '13306': 13308n, '13310': 13312n, '13311': 13313n, '13315': 13317n, '13316': 13318n, '13320': 13322n, '13321': 13323n };
/**
 * Whether `payer` holds the cover certificate for `policyId` (one CIS-2 balanceOf on the certificate
 * contract; 1 while the policy is active, unexpired and not used up). Any merchant can make this call.
 */
export async function certificateHeld(payer: string, policyId: bigint, certificate = 13120n) {
  const owner = AccountAddress.fromBase58(payer).decodedAddress;
  const q = Uint8Array.from([1, 0, 8, ...new Uint8Array(new BigUint64Array([policyId]).buffer), 0, ...owner]);
  const r = await grpc.invokeContract({ contract: ContractAddress.create(certificate, 0n), method: ReceiveName.fromString('kuasa_certificate.balanceOf'), parameter: Parameter.fromBuffer(q.buffer as ArrayBuffer) });
  if (r.tag !== 'success' || !r.returnValue) throw new Error('certificate unreadable');
  const b = new Uint8Array(ReturnValue.toBuffer(r.returnValue));
  return { holds: b[2] === 1, contract: `<${certificate},0>`, tokenId: [...new Uint8Array(new BigUint64Array([policyId]).buffer)].map((x) => x.toString(16).padStart(2, '0')).join(''), standard: 'CIS-2 balanceOf' };
}

/** The open, bonded registry of insurers (kuasa-market). */
export const MARKET_REGISTRY = 13324n;
export async function marketInsurers() {
  const r = await grpc.invokeContract({ contract: ContractAddress.create(MARKET_REGISTRY, 0n), method: ReceiveName.fromString('kuasa_market.insurers'), parameter: Parameter.empty() });
  if (r.tag !== 'success' || !r.returnValue) return [];
  return decodeMarketInsurers(new Uint8Array(ReturnValue.toBuffer(r.returnValue)));
}
/** Each insurer publishes on its own CIS-8004 entry. */
const tokenOf = (cover: bigint) => MARKET.find((m) => m.cover === cover)?.token ?? INSURER_TOKEN;
/** An insurer's self-description on its own entry (kuasa:insurer: cover, pool, operator, price, url). */
export async function insurerInfo(cover: bigint) { return fields(await metadata(tokenOf(cover), 'kuasa:insurer')); }
export async function decisionOf(claimId: number, cover = CURRENT) {
  const f = fields(await metadata(tokenOf(cover), claimKey('decision', cover, claimId)));
  return f ? { by: f.by as 'auto' | 'human' | 'panel' | undefined, verdict: f.verdict, reason: f.reason } : null;
}

/** Circuit breaker: the insurer's purchase hold on an agent payer (kuasa:hold:<payer>), if one is in force. */
export async function holdOf(payer: string) {
  // any insurer on the market may pause an agent it insures
  for (const t of [INSURER_TOKEN, ...MARKET.map((m) => m.token)]) {
    const v = await metadata(t, `kuasa:hold:${payer}`);
    if (v?.startsWith('hold')) return fields(v);
  }
  return null;
}

const SHOP_TOKEN = [0xf3, 0x04, 0, 0, 0, 0, 0, 0]; // the demo shop's CIS-8004 agent token
/** The shop (the other party to every purchase) attests whether a claim's orders are in its records. */
export async function attestationOf(claimId: number, cover = CURRENT) {
  const v = await metadata(SHOP_TOKEN, claimKey('attest', cover, claimId));
  return v ? v.split(';')[0] : null;
}
