/**
 * "Insured" as a Web3 ID credential (CIS-4), end to end on testnet:
 *   1. Kuasa Cover runs a CIS-4 credential registry (contracts/kuasa-credentials, Concordium's example)
 *   2. it issues Alice's agent a credential from the agent's live policy on kuasa-cover: insurer, cover
 *      contract, policy id, valid until (commitments signed by tools/web3id-issuer, registered on-chain)
 *   3. the agent proves to a shop, in zero knowledge, only "insured by a market insurer, valid past today"
 *      (no policy id, no dates revealed)
 *   4. the shop verifies the proof against the registry on-chain (issuer key, credential status)
 * The holder's key, values and randomness stay with the agent (.kuasa/web3id/); the presentation is
 * published (docs/explorer/credentials/presentation.json) so anyone can re-verify it.
 * State: state.credentialRegistry, state.credentialsModuleRef. Re-running issues nothing twice; a new policy gets a new
 * credential, recorded in lib/issued-credentials.json so the hosted service revokes it when the policy ends.
 *   tsx insured-credential.ts
 */
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, KuasaCover, submit } from '@kuasa/chain';
import { acct } from './lib/mandate.js';
import { issued, ISSUED_FILE, verifyInsured } from './lib/insured-verify.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const DIR = new URL('../.kuasa/web3id/', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 2));
const grpc = connect();
const link = (h: string) => `https://ccdexplorer.io/testnet/transaction/${h}`;
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const issuerAccount = acct('insurer', 1); // Kuasa Cover's operator
const PUBLIC = 'https://kuasa-explorer.vercel.app/credentials';
const TYPE = 'KuasaInsuredCredential';
mkdirSync(DIR, { recursive: true, mode: 0o700 }); // the agent's and the issuer's secrets: owner only

/** An Ed25519 key pair kept in .kuasa/web3id/<name>.json (raw 32-byte hex). */
function key(name: string) {
  const f = new URL(`${name}.json`, DIR);
  if (!existsSync(f)) {
    const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) as { d: string; x: string };
    writeFileSync(f, JSON.stringify({ secret: Buffer.from(jwk.d, 'base64url').toString('hex'), public: Buffer.from(jwk.x, 'base64url').toString('hex') }), { mode: 0o600, flag: 'wx' });
  }
  return JSON.parse(readFileSync(f, 'utf8')) as { secret: string; public: string };
}
const issuerKey = key('issuer');


// 1. the registry
const moduleFile = new URL('../contracts/kuasa-credentials/concordium-out/module.wasm.v1', import.meta.url);
if (!st.credentialsModuleRef) {
  const r = await submit(grpc, Transaction.deployModule({ source: new Uint8Array(readFileSync(moduleFile)) }) as Transaction.Builder, issuerAccount);
  const s = r.summary.summary as any;
  st.credentialsModuleRef = String(s.moduleDeployed?.contents ?? '');
  if (!st.credentialsModuleRef) throw new Error(`deploy failed: ${JSON.stringify(s, bigintJson)}`);
  save();
  console.log('CIS-4 module', st.credentialsModuleRef, link(r.hash));
}
const schema = Buffer.from(readFileSync(new URL('../contracts/kuasa-credentials/concordium-out/schema.b64', import.meta.url), 'utf8').trim(), 'base64');
if (!st.credentialRegistry) {
  const none = { None: [] };
  const param = sdk.serializeInitContractParameters(sdk.ContractName.fromString('credential_registry'), {
    issuer_metadata: { url: `${PUBLIC}/issuer.json`, hash: none },
    credential_type: { credential_type: TYPE },
    schema: { schema_ref: { url: `${PUBLIC}/insured-schema.json`, hash: none } },
    issuer_account: none,
    issuer_key: issuerKey.public,
    revocation_keys: [],
  }, ab(schema));
  const r = await submit(grpc, Transaction.initContract({
    amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(st.credentialsModuleRef),
    initName: sdk.ContractName.fromString('credential_registry'), param,
  }, sdk.Energy.create(30_000)) as Transaction.Builder, issuerAccount);
  const s = r.summary.summary as any;
  if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
  st.credentialRegistry = String(s.contractInitialized.address.index);
  save();
  console.log('kuasa-credentials (CIS-4 registry)', `<${st.credentialRegistry},0>`, link(r.hash));
}
const registryAddr = sdk.ContractAddress.create(BigInt(st.credentialRegistry), 0n);
const registry = await sdk.CIS4Contract.create(grpc, registryAddr);

// 2. the credential, from the agent's live policy on kuasa-cover
const payer = acct('alice', 1).address.address;
const cover = new KuasaCover(grpc, BigInt(st.cover));
let policyId = -1n;
for (let n = 0n; ; n++) {
  const p = await cover.policy(n);
  if (!p) break;
  if (String(p.agentPayer) === payer && p.status === 'Active' && Number(p.validUntilMs) > Date.now()) policyId = n;
}
if (policyId < 0n) throw new Error('Alice\'s agent has no live policy');
const policy = (await cover.policy(policyId))!;
const validUntil = new Date(Number(policy.validUntilMs)).toISOString();
// one holder key per policy: a revoked CIS-4 entry cannot be registered again, and a new policy is a new credential
const holderKey = key(`alice-agent-p${policyId}`);
const credFile = new URL(`alice-agent-p${policyId}-credential.json`, DIR);
const held = existsSync(credFile) ? JSON.parse(readFileSync(credFile, 'utf8')) : null;
let cred = held;
if (!held || held.policyId !== String(policyId)) {
  const values = { insurer: 'Kuasa Cover', coverContract: String(st.cover), policyId: Number(policyId), validUntil: { type: 'date-time', timestamp: validUntil } };
  const global = await grpc.getCryptographicParameters();
  const signer = new URL(`../tools/web3id-issuer/target/release/web3id-issuer${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url);
  const signed = JSON.parse(execFileSync(fileURLToPath(signer), { input: JSON.stringify({ global, values, holder: holderKey.public, issuer: { index: Number(st.credentialRegistry), subindex: 0 }, signKey: issuerKey.secret }) }).toString()) as { randomness: Record<string, string>; signature: string };
  const h = await registry.registerCredential(issuerAccount.signer, { senderAddress: issuerAccount.address, energy: sdk.Energy.create(10_000) }, {
    holderPubKey: holderKey.public, holderRevocable: true, validFrom: sdk.Timestamp.fromDate(new Date()),
    validUntil: sdk.Timestamp.fromMillis(Number(policy.validUntilMs)), metadataUrl: { url: `${PUBLIC}/insured-metadata.json` },
  });
  const out = await grpc.waitForTransactionFinalization(h);
  if (out.summary.type !== 'accountTransaction' || out.summary.transactionType === 'failed') throw new Error(`registerCredential rejected: ${JSON.stringify(out.summary, bigintJson).slice(0, 400)}`);
  cred = { policyId: String(policyId), values, ...signed, registerTx: sdk.TransactionHash.toHexString(h) };
  writeFileSync(credFile, JSON.stringify(cred, null, 2), { mode: 0o600 }); // the agent's secrets: values and randomness
  // the issuer's own record, so the hosted service revokes this credential when its policy ends
  writeFileSync(ISSUED_FILE, JSON.stringify([...issued(), { holder: holderKey.public, cover: String(st.cover), policyId: String(policyId), registerTx: cred.registerTx }], null, 2));
  console.log('recorded in scripts/lib/issued-credentials.json: commit and deploy it so the hosted issuer can revoke this credential');
  console.log(`issued: Alice's agent holds an "insured" credential for policy ${policyId}`, link(cred.registerTx));
}
console.log('credential status on-chain:', sdk.CIS4.CredentialStatus[await registry.credentialStatus(holderKey.public)]);

// 3. the agent proves only what the shop asks
const nonce = randomBytes(16).toString('hex');
const challenge = createHash('sha256').update(`kuasa-shop:${nonce}`).digest('hex');
const did = sdk.createWeb3IdDID('Testnet', holderKey.public, registryAddr.index, registryAddr.subindex);
const statement = new sdk.Web3StatementBuilder()
  .addForVerifiableCredentials([registryAddr], (b) => b.addMembership('insurer', ['Kuasa Cover', 'Kuasa Re']).addRange('validUntil', new Date(), new Date('9999-12-31T00:00:00Z')))
  .getStatements()[0].statement;
const subject = { id: `did:ccd:testnet:pkc:${holderKey.public}`, attributes: { insurer: cred.values.insurer, coverContract: cred.values.coverContract, policyId: BigInt(cred.values.policyId), validUntil: cred.values.validUntil } };
const presentation = sdk.getVerifiablePresentation({
  request: { challenge, credentialStatements: [{ id: did, statement, type: ['VerifiableCredential', 'ConcordiumVerifiableCredential', TYPE] }] },
  globalContext: await grpc.getCryptographicParameters(),
  commitmentInputs: [sdk.createWeb3CommitmentInput(holderKey.secret, subject, cred.randomness, cred.signature)],
});
console.log('the agent proves: its insurer is Kuasa Cover or Kuasa Re, and its cover is valid past today; nothing else is revealed');

// 4. the shop verifies it against the chain
const check = await verifyInsured(presentation.toString(), challenge);
const ok = check.valid;
console.log('the shop verifies: proof', ok ? 'valid' : 'NOT valid', '| credential status', check.status.join(','), '| issued by', `<${st.credentialRegistry},0>`);
const json = JSON.stringify({ challenge, nonce, statement: 'insurer in {Kuasa Cover, Kuasa Re} and validUntil in [now, 9999)', registry: `<${st.credentialRegistry},0>`, presentation: JSON.parse(presentation.toString()) }, null, 2);
writeFileSync(new URL('../docs/explorer/credentials/presentation.json', import.meta.url), json);
st.insuredCredential = { registry: st.credentialRegistry, holder: holderKey.public, policyId: cred.policyId, registerTx: cred.registerTx, verifiedAt: new Date().toISOString(), ok };
save();
process.exit(ok ? 0 : 1);
