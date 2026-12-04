/**
 * A Kuasa Cover CIS-4 registry whose issuer key is derived from the operator account (insured-issue.ts
 * issuerKey), so the hosted service can issue "insured" credentials without a separate secret. Same module
 * as the first registry <13236,0> (whose key lives only on the laptop). Writes state.credentialRegistry.
 *   tsx credential-registry.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, submit } from '@kuasa/chain';
import { acct } from './lib/mandate.js';
import { issuerKey } from './lib/insured-issue.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const PUBLIC = 'https://kuasa-explorer.vercel.app/credentials';
const schema = Buffer.from(readFileSync(new URL('../contracts/kuasa-credentials/concordium-out/schema.b64', import.meta.url), 'utf8').trim(), 'base64');
const none = { None: [] };
const param = sdk.serializeInitContractParameters(sdk.ContractName.fromString('credential_registry'), {
  issuer_metadata: { url: `${PUBLIC}/issuer.json`, hash: none },
  credential_type: { credential_type: 'KuasaInsuredCredential' },
  schema: { schema_ref: { url: `${PUBLIC}/insured-schema.json`, hash: none } },
  issuer_account: none,
  issuer_key: issuerKey().public,
  revocation_keys: [],
}, schema.buffer.slice(schema.byteOffset, schema.byteOffset + schema.length) as ArrayBuffer);
const r = await submit(connect(), Transaction.initContract({
  amount: sdk.CcdAmount.zero(), moduleRef: sdk.ModuleReference.fromHexString(st.credentialsModuleRef),
  initName: sdk.ContractName.fromString('credential_registry'), param,
}, sdk.Energy.create(30_000)) as Transaction.Builder, acct('insurer', 1));
const s = r.summary.summary as any;
if (!s.contractInitialized) throw new Error(`init failed: ${JSON.stringify(s, bigintJson)}`);
st.credentialRegistryV1 ??= st.credentialRegistry;
st.credentialRegistry = String(s.contractInitialized.address.index);
writeFileSync(STATE, JSON.stringify(st, null, 2));
console.log(`kuasa-credentials <${st.credentialRegistry},0>, issuer key derived from the operator: https://ccdexplorer.io/testnet/transaction/${r.hash}`);
process.exit(0);
