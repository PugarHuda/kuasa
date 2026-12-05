/**
 * Mistake-to-payout time, measured on-chain: for each recorded parametric run, the block time of the
 * agent's second (duplicate) payment and of the insurer's payout. Writes docs/explorer/payout-speed.json,
 * which the explorer shows. Usage: tsx payout-speed.ts
 */
import { writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { readFileSync } from 'node:fs';
import { connect } from '@kuasa/chain';

// claim on the live book (kuasa-cover v5.1), duplicate payment, payout: from the hosted Try it runs (daily-try logs)
const RUNS: [number, string, string][] = [
  [1, '09f868fa05a02aa2957116de859c47c230b321d7b45fdc51a8be525a78c8501f', '45041accc75c91fb9d66c011add93fed4b572fceb0be1a87fd4d1a8cd003d23c'],
  [5, '5b328ba3ad79b1bc5cb1921628de28ae430e995dc253ab47e4f73728d4f4e420', '749392c3e7e28ed1593e6f2ae896e744516e9340c29099b737ab7f5876778c57'],
  [6, 'dada1f79421c494f3f3b90963a1b0b390fb61515b1a343adda2288bfe0067015', '99fa4616e47a3291ce6d4ed5966d410320a5911a93e059876c3fa5a4a0b33c1c'],
  [7, '21d9541d5dc5189c1d736e6adc5266536756a65b5b481c7a8e831da0b765b61f', '12fb96605606808ece9907d296e90fadb06387fd9d2dd3d700a5d0c5110d5477'],
];
const grpc = connect();
async function timeOf(hash: string) {
  const s = await grpc.getBlockItemStatus(sdk.TransactionHash.fromHexString(hash));
  if (s.status !== 'finalized') throw new Error(`${hash} not finalized`);
  return (await grpc.getBlockInfo(s.outcome.blockHash)).blockSlotTime.getTime();
}
const runs = [];
for (const [claim, mistake, payout] of RUNS) {
  const seconds = Math.round(((await timeOf(payout)) - (await timeOf(mistake))) / 1000);
  runs.push({ claim, mistake, payout, seconds });
  console.log(`claim ${claim}: ${seconds}s from the duplicate payment to the payout`);
}
const sorted = runs.map((r) => r.seconds).sort((a, b) => a - b);
const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
writeFileSync(new URL('../docs/explorer/payout-speed.json', import.meta.url), JSON.stringify({ cover: Number((JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { cover: string }).cover), medianSeconds: median, runs }, null, 2));
console.log(`median ${median}s over ${runs.length} runs`);
process.exit(0);
