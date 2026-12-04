/**
 * Kuasa Cover's second CIS-4 registry, for "agent record" credentials (KuasaAgentRecordCredential: a registry
 * has one credential type). Same module and same derived issuer key as credential-registry.ts.
 * Writes state.recordRegistry.
 *   tsx record-registry.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { bigintJson, connect, submit } from '@kuasa/chain';
import { RECORD_CREDENTIAL_TYPE } from '@kuasa/merchant';
import { acct } from './lib/mandate.js';
import { issuerKey } from './lib/insured-issue.js';

const STATE = new URL('../.kuasa/state.json', import.meta.url);
const st = JSON.parse(readFileSync(STATE, 'utf8')) as Record<string, any>;
const PUBLIC = 'https://kuasa-explorer.vercel.app/credentials';
const schema = Buffer.from(readFileSync(new URL('../contracts/kuasa-credentials/concordium-out/schema.b64', import.meta.url), 'utf8').trim(), 'base64');
const none = { None: [] };
const param = sdk.serializeInitContractParameters(sdk.ContractName.fromString('credential_registry'), {
  issuer_metadata: { url: `${PUBLIC}/issuer.json`, hash: none },
  credential_type: { credential_type: RECORD_CREDENTIAL_TYPE },
  schema: { schema_ref: { url: `${PUBLIC}/record-schema.json`, hash: none } },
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
st.recordRegistry = String(s.contractInitialized.address.index);
writeFileSync(STATE, JSON.stringify(st, null, 2));
console.log(`kuasa agent records <${st.recordRegistry},0>: https://ccdexplorer.io/testnet/transaction/${r.hash}`);
process.exit(0);
