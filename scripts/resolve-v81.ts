/**
 * The two claims left on the archived v8.1 book <13315,0> when production moved to v8.2:
 *   claim 2 (WI10, filed with fileWrongItem; held by the insurer because the demo shop's duplicates that day passed the
 *     merchant-wide review threshold): a human approves it; the insurer pays 2.5 EUDemo and records it.
 *   claim 3 (a duplicate the insurer held, the agent countered): stuck on v8.1, which barred the operator from deciding a
 *     countered claim and allowed nobody else to (above the automatic limit). Fixed in v8.2; here the insurer pays the
 *     11.5 EUDemo ex gratia, with a memo naming the claim. The claim stays Assessed on-chain.
 * Usage: tsx resolve-v81.ts
 */
import { readFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { bigintJson, connect, KuasaCover } from '@kuasa/chain';
import { acct } from './lib/mandate.js';

const grpc = connect();
const book = new KuasaCover(grpc, 13315n);
const operator = acct('insurer', 1), pool = acct('insurer', 0), agent = acct('alice', 1);
const key = (JSON.parse(readFileSync(new URL('../.kuasa/accounts/insurer.json', import.meta.url), 'utf8')).accounts as { credNumber: number; key: string }[]).find((a) => a.credNumber === 0)!.key;
const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
const pay = async (micro: bigint, memo: string) => {
  const h = await sdk.Token.transfer(token, pool.address, { recipient: agent.address, amount: sdk.TokenAmount.create(micro, 6), memo: sdk.CborMemo.fromString(memo) }, sdk.buildBasicAccountSigner(key), undefined, { autoScale: false, validate: true });
  await grpc.waitForTransactionFinalization(h);
  return sdk.TransactionHash.toHexString(h);
};
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const c2 = await book.claim(2n);
if (c2?.status.tag === 'Assessed') console.log('claim 2 approved by a human', link((await book.decide(2n, true, operator)).hash));
if ((await book.claim(2n))?.status.tag === 'Approved') {
  const tx = await pay(2_500_000n, 'kuasa claim <13315,0>:2 WI10');
  console.log('claim 2 paid 2.5 EUDemo', link(tx));
  console.log('claim 2 recorded as paid', link((await book.recordPayout(2n, tx, 2_500_000n, operator)).hash));
}
const c3 = await book.claim(3n);
if (c3?.status.tag === 'Assessed') console.log('claim 3 paid ex gratia 11.5 EUDemo', link(await pay(11_500_000n, 'kuasa ex gratia: claim <13315,0>:3, stuck on v8.1 (fixed in v8.2)')));
console.log(JSON.stringify({ c2: (await book.claim(2n))?.status, c3: (await book.claim(3n))?.status }, bigintJson));
process.exit(0);
