import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner, ReturnValue } from '@concordium/web-sdk';
import { makePayerProof } from '../src/payer-proof.js';
import { encodeBalanceOf, requireCover } from '../src/cover-check.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const b64u = (s: string) => Buffer.from(s, 'base64url').toString('hex');
const priv = b64u(privateKey.export({ format: 'jwk' }).d!);
const pub = b64u(publicKey.export({ format: 'jwk' }).x!);
const PAYER = AccountAddress.fromBuffer(new Uint8Array(32).fill(2).buffer).address;
const AUD = 'https://shop.example';
const NOW = 1_800_000_000_000;

function fakeGrpc(insured: Set<string>) {
  let calls = 0;
  return {
    get calls() { return calls; },
    getAccountInfo: async () => ({ accountAddress: AccountAddress.fromBase58(PAYER), accountThreshold: 1, accountCredentials: { 0: { v: 0, value: { type: 'normal', contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } } } } } } }) as never,
    invokeContract: async (q: { parameter: { buffer: ArrayBuffer } }) => {
      calls++;
      const p = new Uint8Array((q.parameter as unknown as { buffer: ArrayBuffer }).buffer);
      const hit = [...insured].some((k) => { const [payer, id] = k.split(':'); return Buffer.from(encodeBalanceOf(BigInt(id), payer)).equals(Buffer.from(p)); });
      return { tag: 'success', returnValue: ReturnValue.fromBuffer(Uint8Array.from([1, 0, hit ? 1 : 0]).buffer) } as never;
    },
  };
}

async function call(mw: ReturnType<typeof requireCover>, headers: Record<string, string>) {
  const res = { statusCode: 200, body: '', setHeader() {}, end(b?: string) { this.body = b ?? ''; } };
  let passed = false;
  await mw({ headers }, res, () => { passed = true; });
  return { passed, status: res.statusCode };
}

test('requireCover lets an insured, proven payer through and refuses everyone else', async () => {
  const grpc = fakeGrpc(new Set([`${PAYER}:7`]));
  const mw = requireCover({ grpc: grpc as never, audience: AUD, certificates: [{ index: 1n, subindex: 0n }], now: () => NOW });
  const proof = await makePayerProof(PAYER, buildBasicAccountSigner(priv), AUD, NOW);
  assert.equal((await call(mw, { ...proof, 'x-kuasa-policy': '7' })).passed, true);
  assert.equal((await call(mw, { ...proof, 'x-kuasa-policy': '8' })).status, 403, 'not the holder of that certificate');
  assert.equal((await call(mw, { ...proof })).status, 403, 'no policy named');
  assert.equal((await call(mw, { 'x-kuasa-payer': PAYER, 'x-kuasa-policy': '7' })).status, 403, 'no proof, even right after a cached success');
  const wrongAud = await makePayerProof(PAYER, buildBasicAccountSigner(priv), 'https://other.example', NOW);
  assert.equal((await call(mw, { ...wrongAud, 'x-kuasa-policy': '7' })).status, 403, 'proof for another seller');
  const before = grpc.calls;
  await call(mw, { ...proof, 'x-kuasa-policy': '7' });
  assert.equal(grpc.calls, before, 'a fresh positive answer is cached');
});

test("requireCover proof 'web3id': a fresh single-use challenge first, then only a valid zero-knowledge proof passes", async () => {
  const grpc = fakeGrpc(new Set());
  const mw = requireCover({ grpc: grpc as never, audience: AUD, proof: 'web3id', now: () => NOW });
  const headers: Record<string, string> = {};
  const res = { statusCode: 200, body: '', setHeader(k: string, v: string) { headers[k] = v; }, end(b?: string) { this.body = b ?? ''; } };
  let passed = false;
  await mw({ headers: {} }, res, () => { passed = true; });
  const challenge = headers['x-kuasa-insured-challenge'];
  assert.equal(res.statusCode, 401);
  assert.match(challenge, /^[0-9a-f]{64}$/);
  // a made-up challenge is refused before any proof check; a garbage proof for a real challenge is refused and burns it
  assert.equal((await call(mw, { 'x-kuasa-insured-proof': 'e30', 'x-kuasa-insured-challenge': 'ab'.repeat(32) })).status, 401);
  assert.equal((await call(mw, { 'x-kuasa-insured-proof': 'e30', 'x-kuasa-insured-challenge': challenge })).status, 403);
  assert.equal((await call(mw, { 'x-kuasa-insured-proof': 'e30', 'x-kuasa-insured-challenge': challenge })).status, 401, 'single use');
  assert.equal(passed, false);
});
