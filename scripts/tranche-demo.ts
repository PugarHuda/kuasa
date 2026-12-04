/**
 * Junior-tranche capital as fungible CIS-2 shares (kuasa-certificate v2, M4): the insurer (the certificate
 * contract's owner) mints one tranche token per capital class to its capital providers, one share per
 * micro-EUDemo of their balance on GET /capital; a holder then transfers shares like any CIS-2 token.
 * Certificates (ids without the top bit) stay non-transferable.
 *   tsx tranche-demo.ts
 */
import { readFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { connect, submit } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const st = JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { cover: string; certificates: Record<string, string> };
const grpc = connect();
const cert = sdk.ContractAddress.create(BigInt(st.certificates[st.cover]), 0n);
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const owner = acct('insurer', 1);
const TRANCHE = (1n << 63n) | 1n; // Kuasa Cover, junior tranche #1

const u64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return [...b]; };
const leb = (n: bigint) => { const o: number[] = []; do { let b = Number(n & 0x7fn); n >>= 7n; if (n) b |= 0x80; o.push(b); } while (n); return o; };
const str = (s: string) => { const b = new TextEncoder().encode(s); const l = new Uint8Array(4); new DataView(l.buffer).setUint32(0, b.length, true); return [...l, ...b]; };
// MintParams { token_id: TokenIdU64 (u8 len 8 + LE), amount: TokenAmountU64 (LEB128), owner: Address::Account, metadata_url: Option<String> }
const mintParam = (to: string, amount: bigint, url?: string) => new Uint8Array([8, ...u64(TRANCHE), ...leb(amount), 0, ...sdk.AccountAddress.fromBase58(to).decodedAddress, ...(url ? [1, ...str(url)] : [0])]);

const capital = await (await fetch('https://kuasa-live.onrender.com/capital', { signal: AbortSignal.timeout(90_000) })).json() as { providers: { provider: string; balance: string }[] };
// the shop's recorder (WI first-loss capital) and one more provider
const holders = capital.providers.filter((p) => BigInt(p.balance) > 0n && p.provider !== owner.address.address).sort((a) => (a.provider === acct('merchant', 1).address.address ? -1 : 1)).slice(0, 2);
const update = async (name: string, msg: Uint8Array, by = owner) => {
  const r = await submit(grpc, Transaction.updateContract({ amount: sdk.CcdAmount.zero(), address: cert, receiveName: sdk.ReceiveName.fromString(`kuasa_certificate.${name}`), message: sdk.Parameter.fromBuffer(msg.slice().buffer as ArrayBuffer) }, sdk.Energy.create(10_000)) as Transaction.Builder, by);
  const s = r.summary.summary as { transactionType?: string; rejectReason?: unknown };
  if (s.transactionType === 'failed' || s.rejectReason) throw new Error(`${name} rejected: ${link(r.hash)}`);
  return r.hash;
};
const cis2 = await sdk.CIS2Contract.create(grpc, cert);
const id = TRANCHE.toString(16).padStart(16, '0').match(/../g)!.reverse().join(''); // TokenIdU64 as CIS-2 hex (LE)
for (const [i, p] of holders.entries()) {
  console.log(`minted ${p.balance} shares (${Number(p.balance) / 1e6} EUDemo of capital) to ${p.provider.slice(0, 8)}… (its capital balance)`, link(await update('mint', mintParam(p.provider, BigInt(p.balance), i === 0 ? 'https://kuasa-explorer.vercel.app/tranche.json' : undefined))));
}
// a holder whose key we have (the shop's recorder, merchant#1) sells 1 share to the shop's treasury (merchant#0)
const seller = acct('merchant', 1), buyer = acct('merchant', 0);
if (holders.some((p) => p.provider === seller.address.address)) {
  const t = await cis2.transfer({ senderAddress: seller.address, energy: sdk.Energy.create(10_000) }, { tokenId: id, tokenAmount: 1_000_000n, from: seller.address, to: buyer.address }, seller.signer);
  await grpc.waitForTransactionFinalization(t);
  console.log('1,000,000 shares (1 EUDemo of capital) transferred, holder to holder', link(sdk.TransactionHash.toHexString(t)));
}
for (const a of [...holders.map((p) => p.provider), buyer.address.address]) console.log(a.slice(0, 8) + '…', 'balanceOf', String((await cis2.balanceOf({ tokenId: id, address: sdk.AccountAddress.fromBase58(a) }))));
process.exit(0);
