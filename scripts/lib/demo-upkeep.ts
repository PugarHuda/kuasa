/**
 * Upkeep for the hosted MCP agent (Bob's), which every visitor's Claude shares. Without it the guide's flow
 * (docs/TRY-IT-YOURSELF.md: refused for lack of cover, buys cover, buys the 24 EUDemo wine) breaks after a few
 * visitors: the wallet runs dry, a part-used policy is too small for the wine yet blocks a new one, the mandate
 * budget runs out. The same housekeeping Try it does for Alice inline (scripts/try.ts).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { connect, KuasaCover, KuasaRegistry, wallet } from '@kuasa/chain';
import { loadProfile } from './identity.js';
import { issueMandate, type MandateState } from './mandate.js';

const EUR = 1_000_000n;
const STATE = new URL('../../.kuasa/state.json', import.meta.url);
/** The dearest item in the guide's flow: a policy with less left than this cannot cover it. */
export const WINE = 24n * EUR;

async function eudemo(addr: string) {
  const info = await connect().getAccountInfo(sdk.AccountAddress.fromBase58(addr));
  const t = (info as unknown as { accountTokens?: { id: unknown; state: { balance: { value: bigint | string } } }[] }).accountTokens?.find((x) => String(x.id) === 'EUDemo');
  return BigInt(t?.state.balance.value ?? 0);
}

/** Returns what it did (empty when nothing was needed). `coverStatus` is the agent's own view of its period policy. */
export async function upkeep(name: string, coverStatus: () => Promise<{ onChain: { policyId?: string | null; periodRemaining?: string }; policies?: { policyId: string; from?: number }[] }>, insurer = 'http://localhost:4023'): Promise<string[]> {
  const done: string[] = [];
  const grpc = connect();
  const st = JSON.parse(readFileSync(STATE, 'utf8')) as MandateState & { cover: string };
  const mine = st.mandates[name];
  const owner = loadProfile(name).accounts.find((a) => a.credNumber === 0)!;

  // 1. the mandate: a fresh 30-day one when its budget is nearly spent, revoked or about to lapse
  const m = await new KuasaRegistry(grpc, BigInt(st.registry!)).view(mine.owner, mine.id);
  if (!m || m.revoked || m.maxTotal - m.spent < 60n * EUR || Number(m.validUntilMs) - Date.now() < 2 * 86_400_000) {
    const fresh = await issueMandate(grpc, st, name, { minAge: 18, euResidency: true });
    writeFileSync(STATE, JSON.stringify(st, null, 2));
    done.push(`new mandate ${fresh.id.slice(0, 12)}… (${fresh.issueTx})`);
  }

  // 2. the period policy: cancelled (unused premium refunded) when it belongs to an old mandate, has too little
  // left for the wine, or is older than half an hour: the agent is idle by then (see render.ts), so the next
  // visitor starts uninsured and sees the guide's whole flow, cover bought over x402 included
  const s = await coverStatus();
  if (s.onChain.policyId !== null && s.onChain.policyId !== undefined) {
    const book = new KuasaCover(grpc, BigInt(st.cover));
    const live = await book.policy(BigInt(s.onChain.policyId));
    const boughtAt = s.policies?.find((p) => p.policyId === String(s.onChain.policyId))?.from ?? 0;
    if (live && (live.mandate.id !== st.mandates[name].id || BigInt(s.onChain.periodRemaining || '0') < WINE || Date.now() - boughtAt > 30 * 60_000)) {
      const c = await book.cancelPolicy(BigInt(s.onChain.policyId), wallet(owner.address, owner.key));
      done.push(`cancelled policy ${s.onChain.policyId} (${c.hash})`);
    }
  }

  // 3. the pause: a visitor whose Claude paid twice leaves the agent paused by the insurer (its claim is paid
  // either way), which would refuse every later visitor's purchase; its owner resumes it, as Try it does for Alice
  const payer = st.mandates[name].payer;
  const console_ = (path: string, init: RequestInit = {}) => fetch(`${insurer}${path}`, { ...init, headers: { 'x-kuasa-console': '1', 'content-type': 'application/json' } }).then((r) => r.json());
  const held = await console_(`/detections/${payer}`).then((d: { hold?: { reason: string } | null }) => d.hold).catch(() => null);
  if (held) { await console_(`/holds/${payer}/clear`, { method: 'POST', body: '{}' }); done.push(`resumed the agent (paused: ${held.reason})`); }

  // 4. the wallet: the shop, where the agent's spending ends up, sends some back
  if (await eudemo(payer) < WINE + 10n * EUR) {
    const shop = loadProfile('merchant').accounts.find((a) => a.credNumber === 0)!;
    if (await eudemo(shop.address) > 100n * EUR) {
      const token = await sdk.Token.fromId(grpc, sdk.TokenId.fromString('EUDemo'));
      const h = await sdk.Token.transfer(token, sdk.AccountAddress.fromBase58(shop.address), { recipient: sdk.AccountAddress.fromBase58(payer), amount: sdk.TokenAmount.create(40n * EUR, 6) }, sdk.buildBasicAccountSigner(shop.key), undefined, { autoScale: false, validate: true });
      await grpc.waitForTransactionFinalization(h);
      done.push(`topped up 40 EUDemo from the shop (${sdk.TransactionHash.toHexString(h)})`);
    }
  }
  return done;
}
