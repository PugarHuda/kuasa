/**
 * "Try it" for judges: the parametric claim, live on testnet, narrated line by line.
 *   1. the insurers on kuasa-market, read from the contract
 *   2. Alice's agent holds Kuasa Cover (bought if none is live)
 *   3. it pays twice for the same loaf; the insurer spots the pair on-chain, pauses the agent at every
 *      shop and files the claim itself
 *   4. the contract approves it after the objection window and the insurer pays; the owner resumes the agent
 * Runs in the same process as the shop and the insurer (scripts/render.ts), against localhost.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { KuasaAgent } from '@kuasa/agent';
import { connect, KuasaCover, KuasaRegistry, wallet } from '@kuasa/chain';
import { loadProfile } from './lib/identity.js';
import { issueMandate, type MandateState } from './lib/mandate.js';
import { decodeMarketInsurers } from '@kuasa/core';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SHOP = 'http://localhost:4021';
const INSURER = 'http://localhost:4023';
const RE = 'http://localhost:4024';
const tx = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const EUR = 1_000_000n;
const TRANSIENT = /unavailable|lookup_failed|UNAVAILABLE|502|429|timed out/i;
const consoleCall = (path: string, init: RequestInit = {}) => fetch(`${INSURER}${path}`, { ...init, headers: { 'x-kuasa-console': '1', 'content-type': 'application/json' } }).then((r) => r.json());

const STATE = new URL('../.kuasa/state.json', import.meta.url);

export async function runTry(log: (line: string) => void) {
  const st = JSON.parse(readFileSync(STATE, 'utf8')) as MandateState & { cover: string; marketContract: string };
  log('1. The insurance market, read from the kuasa-market contract');
  const iv = await connect().invokeContract({ contract: sdk.ContractAddress.create(BigInt(process.env.KUASA_MARKET ?? st.marketContract), 0n), method: sdk.ReceiveName.fromString('kuasa_market.insurers'), parameter: sdk.Parameter.empty() });
  if (iv.tag === 'success' && iv.returnValue) {
    for (const i of decodeMarketInsurers(new Uint8Array(sdk.ReturnValue.toBuffer(iv.returnValue)))) log(`   ${i.name}: cover contract <${i.cover},0>, bond ${Number(i.bond) / 1e6} CCD${i.exitAt ? ' (leaving)' : ''}`);
  }

  // the hosted demo spends Alice's budget run after run: once too little is left for a run (or the mandate
  // is about to lapse), her owner proves her attributes again and issues a fresh 30-day mandate
  const m = await new KuasaRegistry(connect(), BigInt(st.registry!)).view(st.mandates.alice.owner, st.mandates.alice.id);
  if (!m || m.revoked || m.maxTotal - m.spent < 60n * EUR || Number(m.validUntilMs) - Date.now() < 2 * 86_400_000) {
    log("   Alice's mandate is used up or ending: her owner proves her attributes again and issues a fresh one");
    const fresh = await issueMandate(connect(), st, 'alice', { minAge: 18, euResidency: true });
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    log(`   new mandate ${fresh.id.slice(0, 12)}…: ${tx(fresh.issueTx)}`);
  }

  // explicit URLs: Kuasa Re's settings share this process's environment (KUASA_INSURER_URL points at Re)
  const alice = KuasaAgent.fromDemo('alice', SHOP, INSURER);
  const payer = st.mandates.alice.payer;
  const bob = KuasaAgent.fromDemo('bob', SHOP, INSURER);
  const order = await bob.quote('/shop/wine/rioja');
  if (order.orderRef) {
    log("   both insurers quote cover for one order: Bob's agent wants a 24 EUDemo bottle of wine");
    for (const [name, at] of [['Kuasa Cover', INSURER], ['Kuasa Re', RE]] as const) {
      const q = await bob.coverQuote(0n, 1, { ref: order.orderRef, amount: BigInt(order.amount!) }, undefined, false, at).catch(() => null) as { premium?: string; refused?: string; factors?: { name: string; multiplier: number }[] } | null;
      log(`   ${name}: ${!q ? 'offline' : q.refused ?? `${Number(q.premium) / 1e6} EUDemo [${(q.factors ?? []).map((f) => `${f.name} x${f.multiplier}`).join(', ')}]`}`);
    }
  }
  // guards and insurance compose: the agent asks vet402 (a payment guard) about the shop before it pays
  const shopToken = Buffer.from((JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { shopAgent: string }).shopAgent, 'hex').readBigUInt64LE();
  const vet = await fetch(`https://vet402-concordium.fly.dev/check?agent=${shopToken}`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null) as { vet402?: { verdict?: string; reason?: string } } | null;
  log(`   vet402 (a payment guard) on the shop, agent #${shopToken}: ${vet?.vet402 ? `${vet.vet402.verdict} (${vet.vet402.reason})` : 'unreachable'}; Kuasa prices that verdict into cover`);
  // the same factor on a payee vet402 has caught not delivering (its own public test seller, agent #1350)
  const failing = await fetch(`${INSURER}/payee-vetting?merchant=4not6An1LB2UUTeQKRDgYHUdpFPVHZbSUtuWbMAVGRLPXTjsHx`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).catch(() => null) as { verdict?: string; premiumMultiplier?: number } | null;
  if (failing?.verdict) log(`   a mandate that allowed vet402's failing test seller (#1350) would be priced x${failing.premiumMultiplier} (vet402: ${failing.verdict})`);
  // testnet housekeeping: every run leaves the agent a few EUDemo poorer (bread, premiums), and the shop is
  // where that money ends up, so the shop sends some back before the agent runs dry in front of a visitor
  const grpc = connect();
  const tokenOf = async (addr: string) => {
    const info = await grpc.getAccountInfo(sdk.AccountAddress.fromBase58(addr));
    const t = (info as unknown as { accountTokens?: { id: unknown; state: { balance: { value: bigint | string } } }[] }).accountTokens?.find((x) => String(x.id) === 'EUDemo');
    return BigInt(t?.state.balance.value ?? 0);
  };
  if (await tokenOf(payer) < 20n * EUR) {
    const shop = loadProfile('merchant').accounts.find((a) => a.credNumber === 0)!;
    if (await tokenOf(shop.address) > 60n * EUR) {
      const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
      const h = await sdk.Token.transfer(token, sdk.AccountAddress.fromBase58(shop.address), { recipient: sdk.AccountAddress.fromBase58(payer), amount: sdk.TokenAmount.create(40n * EUR, 6) }, sdk.buildBasicAccountSigner(shop.key), undefined, { autoScale: false, validate: true });
      await grpc.waitForTransactionFinalization(h);
      log(`   the agent's wallet ran low: the demo shop sends it 40 test EUDemo back: ${tx(sdk.TransactionHash.toHexString(h))}`);
    }
  }

  log("2. Alice's agent and its cover");
  // a run cut short leaves the agent paused: its owner resumes it first, as after every finished run
  const held = await alice.detections().then((d) => (d as { hold?: string | null }).hold).catch(() => null);
  if (held) { await consoleCall(`/holds/${payer}/clear`, { method: 'POST', body: '{}' }); log('   the agent was still paused by an earlier run; its owner resumes it'); }
  const status = await alice.coverStatus();
  // a policy follows the mandate it was bought under: after a fresh mandate the agent re-insures
  const coverBook = new KuasaCover(connect(), BigInt(st.cover));
  const live = status.onChain.policyId !== null && status.onChain.policyId !== undefined ? await coverBook.policy(BigInt(status.onChain.policyId)) : null;
  const stale = !!live && live.mandate.id !== st.mandates.alice.id;
  if (stale || BigInt(status.onChain.periodRemaining || '0') < 10n * EUR) {
    // too little cover left for a claim: a claim approved beyond the limit could never be paid, and the
    // public keeper would slash the insurer for it. The owner cancels (refunded pro rata) and the agent re-insures.
    // the agent can hold more than one live period policy (a proof run issues its own): the insurer sells new period
    // cover only once none is left, so the owner cancels each in turn (found by an outside tester, 8 Dec)
    const owner = loadProfile('alice').accounts.find((a) => a.credNumber === 0)!;
    for (let n = 0, cur = status.onChain; n < 5 && cur.policyId !== null && cur.policyId !== undefined; n++) {
      const id = BigInt(cur.policyId);
      const c = await coverBook.cancelPolicy(id, wallet(owner.address, owner.key));
      log(`   ${n === 0 ? (stale ? 'the policy belongs to the old mandate' : `only ${Number(cur.periodRemaining) / 1e6} EUDemo of cover left`) : 'another live policy of this agent'}: the owner cancels policy ${id} (unused premium refunded): ${tx(c.hash)}`);
      for (let i = 0; i < 20 && String((cur = (await alice.coverStatus()).onChain).policyId) === String(id); i++) await sleep(3000);
    }
    log('   the agent buys 50 EUDemo of cover for 30 days over x402');
    const bought = await alice.coverBuy(50n * EUR, 30) as { ok?: boolean; premium?: string; paymentTx?: string; reasons?: string[] };
    if (!bought.ok) throw new Error(`cover not bought: ${JSON.stringify(bought.reasons)}`);
    log(`   premium ${Number(bought.premium) / 1e6} EUDemo paid: ${tx(bought.paymentTx!)}`);
  } else log(`   covered: ${Number(status.onChain.periodRemaining) / 1e6} EUDemo of cover left on policy ${status.onChain.policyId}`);
  // Web3 ID: a seller that serves insured agents only asks for a zero-knowledge proof, not the policy
  if (process.env.KUASA_ISSUER_URL) {
    try {
      const r = await alice.proveInsuredTo(new URL('/members', process.env.KUASA_ISSUER_URL).toString());
      const cred = await alice.insuredCredential();
      log(`   a members-only seller asks for proof of cover: the agent answers with a zero-knowledge "insured" proof (Web3 ID credential for policy ${cred.values.policyId}${cred.registerTx ? `, issued ${tx(cred.registerTx)}` : ''})`);
      log(`   seller: ${r.status === 200 ? 'accepted; it learned only that a market insurer covers this agent past today' : `refused (${r.status}) ${r.body.slice(0, 120)}`}`);
    } catch (e) { log(`   (the zero-knowledge "insured" proof was skipped: ${(e as Error).message.slice(0, 120)}${(e as { cause?: Error }).cause ? ` (${(e as { cause?: Error }).cause!.message})` : ''})`); }
  }
  // the agent's record, priced without being seen: "covered" (limit >= 10 EUDemo) and "clean" (also no paid claim)
  if (process.env.KUASA_ISSUER_URL) {
    for (const tier of ['covered', 'clean'] as const) {
      try {
        const r = await alice.proveRecordTo(new URL(`/record-deal?tier=${tier}`, process.env.KUASA_ISSUER_URL).toString());
        log(`   a seller with a "${tier}" price asks for the agent's record: ${r.status === 200 ? `accepted, ${JSON.parse(r.body).deal}` : `refused (${r.status}) ${r.body.slice(0, 100)}`}`);
      } catch (e) { log(`   a seller with a "${tier}" price: ${(e as Error).message.includes('does not meet') ? 'the agent cannot prove it (it has paid claims), so it pays the normal price; the seller still learns nothing' : `skipped: ${(e as Error).message.slice(0, 120)}`}`); }
    }
  }

  log('3. The mistake: the agent pays twice for the same loaf of bread (3 EUDemo)');
  const txs: string[] = [];
  let mistakeAt = Date.now();
  const detected = async () => (await alice.detections()).detections.find((d) => d.paymentTxs.some((t) => txs.includes(t)));
  // two paid orders make the mistake: a refused attempt (a throttled testnet node) does not count, four attempts at most
  for (let n = 0; txs.length < 2 && n < 4 && !(await detected()); n++) {
    let r: { ok: boolean; paymentTx?: string; reasons?: string[] } = { ok: false };
    for (let i = 0; i < 5; i++) {
      r = await alice.buy('/shop/groceries/bread') as typeof r;
      if (r.ok || !TRANSIENT.test(JSON.stringify(r.reasons))) break;
      await sleep(3000);
    }
    if (r.ok && r.paymentTx) { txs.push(r.paymentTx); mistakeAt = Date.now(); log(`   paid: ${tx(r.paymentTx)}`); }
    else log(`   refused by the shop: ${JSON.stringify(r.reasons)}`);
    for (let i = 0; i < 8 && !(await detected()); i++) await sleep(5000);
  }
  log('   the insurer watches every finalized block for duplicate payments by agents it insures…');
  let d: Awaited<ReturnType<typeof detected>>;
  for (let i = 0; i < 60; i++) {
    d = await detected();
    if (d?.claimId !== undefined) break;
    await sleep(5000);
  }
  if (d?.claimId === undefined) throw new Error('the insurer did not file a claim within 5 minutes');
  // whoever files first: the insurer, or any keeper (the policyholder's own self-keeper.ts). On kuasa-cover v6 it is
  // filed with fileParametric: the contract reads both receipts on registry v2 and assesses the claim itself
  const byInsurer = (d as { filedBy?: string }).filedBy === 'insurer';
  const c0 = (await consoleCall('/state') as { claims: { claimId: string; parametric?: boolean }[] }).claims.find((x) => String(x.claimId) === String(d!.claimId));
  log(`   duplicate found. The agent is paused at every shop, and ${byInsurer ? `the insurer filed claim ${d.claimId}` : `claim ${d.claimId} was filed on-chain first by a keeper (anyone may: self-keeper.ts)`}${c0?.parametric ? ': the contract read both receipts itself and assessed it, no operator' : ''}`);
  const refused = await alice.quote('/shop/groceries/bread');
  if (!refused.ok) log(`   a third purchase is refused before any money moves: ${JSON.stringify(refused.reasons)}`);

  log('4. Payout: no human. The contract approves it once the objection window has passed');
  for (let i = 0; i < 40; i++) {
    const c = (await consoleCall('/state') as { claims: { claimId: string; paid?: string; autoApproveTx?: string; parametric?: boolean }[] }).claims.find((x) => String(x.claimId) === String(d!.claimId));
    if (c?.paid) {
      if (c.autoApproveTx) log(`   approved by the contract ${c.parametric ? '(finalizeParametric: anyone may call it once the window is over, the caller who filed gets the keeper bounty)' : 'rules (autoApprove)'}: ${tx(c.autoApproveTx)}`);
      else if (c.parametric) log('   approved by the contract: a keeper finalized it once the window was over (finalizeParametric)');
      log(`   paid to the agent: ${tx(c.paid)}`);
      const secs = Math.round((Date.now() - mistakeAt) / 1000);
      log(`   from the mistake to the payout: ${Math.floor(secs / 60)} min ${secs % 60} s, no human involved`);
      break;
    }
    await sleep(10_000);
  }
  await consoleCall(`/holds/${payer}/clear`, { method: 'POST', body: '{}' });
  log('   the owner resumes the agent. Done: every link above is a Concordium testnet transaction.');
}
