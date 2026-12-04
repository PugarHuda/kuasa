/**
 * Verified-by-Concordium badges for the demo agents and the shop.
 *
 *   tsx badges.ts build   writes docs/agents/<name>.json (A2A Agent Card + Kuasa extension + the
 *                         Concordium badge injected by the hosted Agent Registry MCP), served by
 *                         GitHub Pages at https://pugarhuda.github.io/kuasa/agents/<name>.json
 *   tsx badges.ts pin     checks the served bytes, pins agent_uri + sha256 on CIS-8004
 *                         (setAgentURI, signed by the token owner) and runs check_badge
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { AGENT_REGISTRY, bigintJson, connect, submit, wallet } from '@kuasa/chain';
import { sha256Hex } from '@kuasa/core';
import { loadProfile } from './lib/identity.js';
import { mcp } from './lib/registry-mcp.js';

const PAGES = process.env.KUASA_PAGES_URL ?? 'https://pugarhuda.github.io/kuasa';
const OUT = new URL('../docs/agents/', import.meta.url);
const state = JSON.parse(readFileSync(new URL('../.kuasa/state.json', import.meta.url), 'utf8')) as { registry: string; cover: string; agents: Record<string, string>; shopAgent: string; insurerAgent: string };
const CRED_REGISTRY = process.env.KUASA_CREDENTIALS ?? '13239';
const tokenDec = (hex: string) => Buffer.from(hex, 'hex').readBigUInt64LE().toString();

const cast = [
  { name: 'alice', profile: 'alice', token: state.agents.alice, title: "Alice's shopping agent", role: 'buyer',
    description: 'Buys groceries and wine for its owner under a Kuasa mandate (budget, categories, merchants) with a ZK proof that the owner is 18+ and an EU resident. Insured with Kuasa Cover.' },
  { name: 'teen', profile: 'teen', token: state.agents.teen, title: "Teen's shopping agent", role: 'buyer',
    description: 'A 16-year-old owner’s agent: may buy groceries, is refused age-restricted goods because no 18+ proof exists. Demo of Kuasa refusing before payment.' },
  { name: 'shop', profile: 'merchant', token: state.shopAgent, title: 'Kuasa demo shop', role: 'merchant',
    description: 'Regulated-goods shop for AI agents: checks mandates, ZK proofs, CIS-8004 status and Kuasa Cover before accepting x402 payments in EUDemo.' },
  { name: 'insurer', profile: 'insurer', token: state.insurerAgent, title: 'Kuasa Cover insurer', role: 'insurer',
    description: 'Insures AI shopping agents against their own mistakes. Prices cover from on-chain facts, sells it over x402, assesses claims from on-chain receipts, pays small claims automatically and big ones after a human approves. Talk to it over A2A (message/send with a data part { skill, ... }); the public endpoint serves the read-only skills, quotes go through the insurer service.' },
];

const only = process.env.ONLY?.split(',');
const picked = () => cast.filter((a) => !only || only.includes(a.name));
const uriOf = (name: string) => `${PAGES}/agents/${name}.json`;

async function build() {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(new URL('../docs/.nojekyll', import.meta.url), '');
  for (const a of picked()) {
    const owner = loadProfile(a.profile).accounts.find((x) => x.credNumber === 0)!.address;
    const card = {
      name: a.title, description: a.description, url: a.role === 'insurer' ? (process.env.KUASA_A2A_URL ?? 'https://kuasa-explorer.vercel.app/a2a') : uriOf(a.name), ...(a.role === 'insurer' ? { preferredTransport: 'JSONRPC' } : {}), version: '1.0.0',
      provider: { organization: 'Kuasa', url: 'https://github.com/PugarHuda/kuasa' },
      defaultInputModes: ['application/json'], defaultOutputModes: ['application/json'],
      capabilities: {
        extensions: [{
          uri: 'https://github.com/PugarHuda/kuasa/blob/main/docs/agents/kuasa-extension-v1.md',
          description: 'Kuasa: mandated, insured agent commerce on Concordium',
          params: { role: a.role, mandateRegistry: `<${state.registry},0>`, cover: `<${state.cover},0>`, asset: 'EUDemo', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27' },
        }],
      },
      skills: a.role === 'insurer'
        ? [
          { id: 'solvency', name: 'Proof of solvency', description: 'Pool balance vs the cover owed by live policies, recomputed from the kuasa-cover contract. Data: { skill: "solvency" }', tags: ['kuasa', 'insurance'] },
          { id: 'risk', name: 'Agent risk', description: 'Paid claims and premium multiplier for an agent payer (experience rating). Data: { skill: "risk", payer }', tags: ['kuasa', 'reputation'] },
          { id: 'verify-evm-agent', name: 'Verify an EVM agent', description: 'Cross-chain: an agent on an EVM chain signs "kuasa-evm-agent:v1:kuasa-explorer.vercel.app:<your nonce>:<unix ms>" with its Ethereum key; the answer is the Concordium agent bound to that key (CIS-8), its badge status and its Kuasa Cover (only if the policy belongs to that agent and owner). Data: { skill: "verify-evm-agent", message, signature, nonce }', tags: ['kuasa', 'cross-chain', 'eip155'] },
          { id: 'cover-status', name: 'Cover status', description: 'Live cover and policies of an agent payer. Data: { skill: "cover-status", payer }', tags: ['kuasa', 'insurance'] },
          { id: 'quote', name: 'Quote cover', description: 'Premium with explained factors. Data: { skill: "quote", mandateUrl, limit, days, proof } where proof holds the x-kuasa-payer* fields signed by the agent payer key. Pay the quote over x402 at /cover/buy.', tags: ['kuasa', 'insurance', 'x402'] },
        ]
        : a.role === 'merchant'
        ? [
          { id: 'sell-regulated-goods', name: 'Sell regulated goods', description: 'x402 checkout gated by Kuasa mandates, ZK proofs and Kuasa Cover', tags: ['x402', 'kuasa'] },
          // the proof-of-insured handshake, A2A side: the seller says what it asks for, the buyer below says it can answer
          { id: 'insured-only', name: 'Serve insured agents only', description: `GET ${'https://kuasa-live.onrender.com'}/members answers 401 with a one-time challenge in x-kuasa-insured-challenge; send your Kuasa "insured" Web3 ID presentation for it in x-kuasa-insured-proof (CIS-4 registry <${CRED_REGISTRY},0>: insurer in {Kuasa Cover, Kuasa Re}, validUntil not past). The policy stays hidden.`, tags: ['kuasa', 'web3id', 'zero-knowledge'] },
        ]
        : [
          { id: 'insured-shopping', name: 'Insured shopping', description: 'Shops within its Kuasa mandate and insures itself with Kuasa Cover', tags: ['x402', 'kuasa', 'insurance'] },
          { id: 'prove-insured', name: 'Prove insured', description: `Answers a seller's x-kuasa-insured-challenge with a zero-knowledge proof of its Kuasa "insured" credential (CIS-4 registry <${CRED_REGISTRY},0>), without revealing the policy`, tags: ['kuasa', 'web3id', 'zero-knowledge'] },
        ],
    };
    // the official builder: badge extension with tokenAddress, owner, agentWallet (bound on-chain with
    // setAgentWallet), registry contracts and the ERC-8004 registration, all computed from chain
    const wallet = await mcp<{ agent_wallet?: string | null }>('get_agent_wallet', { token_id: tokenDec(a.token), network: 'testnet' }).catch(() => ({ agent_wallet: null }));
    const endpoint = a.role === 'insurer' ? (process.env.KUASA_A2A_URL ?? 'https://kuasa-explorer.vercel.app/a2a') : a.role === 'buyer' ? 'https://kuasa-live.onrender.com/mcp' : 'https://kuasa-live.onrender.com';
    const res = await mcp<Record<string, unknown>>('build_agent_card', {
      name: card.name, description: card.description, agent_uri: uriOf(a.name), owner_account: owner, agent_wallet: wallet.agent_wallet ?? null,
      token_id: tokenDec(a.token), skills: card.skills, provider: card.provider, documentation_url: 'https://github.com/PugarHuda/kuasa/blob/main/docs/JUDGING.md',
      services: { [a.role === 'insurer' ? 'a2a' : a.role === 'buyer' ? 'mcp' : 'shop']: endpoint }, network: 'testnet',
    });
    const built = JSON.parse(res.agent_card_json as string) as Record<string, any>;
    // our own extension next to the badge, and the ERC-8004 registration-file fields
    built.capabilities.extensions.push(card.capabilities.extensions[0]);
    if (a.role === 'insurer') built.preferredTransport = 'JSONRPC';
    Object.assign(built, {
      type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
      services: [{ name: a.role === 'insurer' ? 'A2A' : a.role === 'buyer' ? 'MCP' : 'web', endpoint }],
      x402Support: true, active: true,
    });
    const body = JSON.stringify(built, null, 2);
    writeFileSync(new URL(`${a.name}.json`, OUT), body);
    console.log(a.name, 'card written', await sha256Hex(body), 'agentWallet', wallet.agent_wallet ?? 'none');
  }
}

async function pin() {
  const grpc = connect();
  for (const a of picked()) {
    const uri = uriOf(a.name);
    const local = readFileSync(new URL(`${a.name}.json`, OUT), 'utf8');
    const served = await (await fetch(uri)).text();
    if (served !== local) throw new Error(`${a.name}: served card differs from docs/agents/${a.name}.json (Pages not deployed yet?)`);
    const hash = await sha256Hex(served);
    const t = Buffer.from(a.token, 'hex');
    const u = Buffer.from(uri);
    const u32 = Buffer.alloc(4); u32.writeUInt32LE(u.length);
    // setAgentURI { token_id: ByteList(u8), agent_uri: Option<String>, metadata_hash: Option<[u8; 32]> }
    const param = Uint8Array.from([t.length, ...t, 1, ...u32, ...u, 1, ...Buffer.from(hash, 'hex')]);
    const acc = loadProfile(a.profile).accounts.find((x) => x.credNumber === 0)!;
    const tx = Transaction.updateContract({
      amount: sdk.CcdAmount.zero(), address: AGENT_REGISTRY, receiveName: sdk.ReceiveName.fromString('CIS-8004.setAgentURI'),
      message: sdk.Parameter.fromBuffer(param.slice().buffer as ArrayBuffer),
    }, sdk.Energy.create(30_000)) as Transaction.Builder;
    const r = await submit(grpc, tx, wallet(acc.address, acc.key));
    const s = r.summary.summary as { transactionType?: string };
    if (s.transactionType === 'failed') throw new Error(`${a.name}: setAgentURI rejected ${JSON.stringify(s, bigintJson)}`);
    const { token_address } = await mcp<{ token_address: string }>('token_address', { contract_index: 12802, token_id: tokenDec(a.token) });
    const check = await mcp<{ agents?: { badge_valid: boolean; issues: unknown[] }[]; badge_valid?: boolean; issues?: unknown[] }>('check_badge', { id: token_address, network: 'testnet' });
    const v = check.agents?.[0] ?? check;
    console.log(a.name, 'pinned', r.hash, 'badge', token_address, 'valid', v.badge_valid, JSON.stringify(v.issues ?? []).slice(0, 300));
  }
}

await (process.argv[2] === 'pin' ? pin() : build());
process.exit(0);
