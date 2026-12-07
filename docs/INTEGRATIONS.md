# Plug Kuasa into the agent stack you already use

Kuasa reaches agents in two ways:

- **MCP:** the Kuasa MCP server (`packages/agent/src/mcp.ts`). Any MCP client can use it to shop under a mandate, insure itself and file claims.
- **A2A:** the insurer's own endpoint, for agents that talk to other agents.

## MCP server

Nine tools:

| Tool | What it does |
|---|---|
| `kuasa_mandate` | Shows the mandate the agent shops under. |
| `kuasa_catalog` | Lists the shop's products and requirements. |
| `kuasa_quote` | Checks a purchase without paying. |
| `kuasa_buy` | Buys over x402. |
| `kuasa_my_payments` | Lists the agent's own purchases (signed request). |
| `cover_quote` | Prices Kuasa Cover. |
| `cover_buy` | Buys Kuasa Cover. |
| `cover_status` | Shows live cover and policies. |
| `file_claim` | Files a claim. |

The server runs as `node --import tsx src/mcp.ts` from `packages/agent`, with `KUASA_AGENT=alice` (or `teen`) choosing the demo agent.

| Stack | How | Verified here |
|---|---|---|
| **Claude Code** (headless) | `claude -p "<task>" --mcp-config kuasa.json --strict-mcp-config --allowedTools mcp__kuasa`. This is what the demo runner does (`packages/console/src/ai-agent.ts`). | Yes: the agent bought cover itself and filed a claim on testnet (see TESTNET.md) |
| **OpenAI Agents SDK** | `new MCPServerStdio({ command: 'node', args: ['--import','tsx','src/mcp.ts'], cwd: 'packages/agent' })`, passed as `mcpServers` of an `Agent`. Code: [`examples/openai-agents`](../examples/openai-agents/index.ts). | Wiring yes: the SDK lists the 9 tools and calls `kuasa_mandate` / `cover_status` against testnet. Model run: needs `OPENAI_API_KEY` |
| **Coinbase AgentKit** (EVM agents) | Three Kuasa actions (`kuasa_prove_insured`, `kuasa_check_counterparty`, `kuasa_insurer_solvency`) in [`examples/agentkit/kuasa.ts`](../examples/agentkit/kuasa.ts), wrapped by `customActionProvider` in `agentkit.ts`. The agent proves its insurance with its own AgentKit wallet. | Actions yes, with a real EVM signer against the public endpoint (`node --import tsx examples/agentkit/index.ts`). AgentKit 0.10.4 itself does not load in this monorepo because of a transitive `@solana/kit` conflict; it is not verified here |
| Claude Desktop, Cursor, other MCP clients | Add `{ "mcpServers": { "kuasa": { "command": "node", "args": ["--import", "tsx", "src/mcp.ts"], "cwd": "<repo>/packages/agent", "env": { "KUASA_AGENT": "alice" } } } }` to the client's MCP config. | Same server, not tested per client |

`kuasa.json` for Claude Code:

```json
{ "mcpServers": { "kuasa": { "command": "node", "args": ["--import", "tsx", "src/mcp.ts"], "env": { "KUASA_AGENT": "alice" } } } }
```

Run `claude` from `packages/agent`, so that `tsx` resolves.

## A2A: talking to the insurer

The insurer is a registered agent:

- **CIS-8004 token:** `2205000000000000`.
- **Badge:** `JyP9UXdod6ZP39bFGudSW` (Verified by Concordium, valid).
- **Agent Card:** [`pugarhuda.github.io/kuasa/agents/insurer.json`](https://pugarhuda.github.io/kuasa/agents/insurer.json). The insurer also serves it at `/.well-known/agent-card.json`.

**Try it now, no setup:** the read-only skills are public at `https://kuasa-explorer.vercel.app/a2a`. This is a Vercel function with no keys; every answer is recomputed from testnet. It is also the `url` on the insurer's Agent Card. `quote` needs the insurer service itself (payer proof, then x402 checkout), which serves the same endpoint at `POST /a2a`.

```bash
curl -s -X POST https://kuasa-explorer.vercel.app/a2a -H 'content-type: application/json' \n  -d '{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"role":"user","messageId":"m1","parts":[{"kind":"data","data":{"skill":"solvency"}}]}}}'
```

Send JSON-RPC `message/send` to `POST /a2a` with a data part:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "message/send",
  "params": { "message": { "role": "user", "messageId": "m1",
    "parts": [{ "kind": "data", "data": { "skill": "risk", "payer": "<agent payer account>" } }] } } }
```

| Skill | Data | Answer |
|---|---|---|
| `solvency` | none | Pool, live exposure, coverage for the whole market (both insurers, current and archived books, both pools), recomputed from the cover contracts; one insurer alone is `GET https://kuasa-live.onrender.com/solvency` (`?insurer=re`) |
| `risk` | `payer` | Paid claims and premium multiplier (experience rating) |
| `cover-status` | `payer` | Live cover and policies |
| `verify-evm-agent` | `message`, `signature`, `nonce` | **Cross-chain.** The caller issues a random nonce (32-64 hex chars). The agent on an EVM chain signs `kuasa-evm-agent:v1:kuasa-explorer.vercel.app:<nonce>:<unix ms>` with its Ethereum key; the message is bound to this verifier, must be fresh (5-minute window, no future timestamps), and the answer echoes the nonce. Cover counts only if the policy was issued for that agent token and owner. The answer has its EVM address, the Concordium agent bound to that key through the CIS-8 External Key Registry, badge validity, live Kuasa Cover and risk. |
| `quote` | `mandateUrl`, `limit`, `days`, `proof`, optional `ap2` (the user's AP2 Intent Mandate; over HTTP send it base64url in `x-ap2-intent-mandate`) | A priced quote. `proof` holds the `x-kuasa-payer`, `x-kuasa-payer-ts` and `x-kuasa-payer-sig` fields, signed by the agent payer key (see `makePayerProof`). Pay it over x402 at `/cover/buy`. |

Before an agent deals with the insurer, it can check the insurer's badge through Concordium's hosted Agent Registry MCP (`check_badge`), as Kuasa agents already do for the shop.

## Agents on other chains

Alice's agent also has an Ethereum key. The owner bound it to the agent in two steps (`scripts/cross-chain.ts`):

1. **CIS-8 `registerExternalKey`** `<12801,0>`. The proof is an `ethereum-personal-sign` signature by the ETH key itself.
2. **CIS-8004 `setExternalReference`.**

A merchant or agent on Base or Ethereum that only knows the agent's `0x` address asks it to sign a challenge, then calls `verify-evm-agent`. `scripts/evm-agent-check.ts` does exactly that against the public endpoint. The Verified-by-Concordium badge and the insurance status become readable from any EVM stack, without a Concordium wallet.

## Card-network agent protocols (Visa Trusted Agent Protocol, Mastercard Agent Pay)

Card networks are adding their own agent identity: Visa's Trusted Agent Protocol has agents sign their HTTP requests with keys that merchants can look up, and Mastercard Agent Pay registers agents and gives them tokenised credentials scoped to what the user allowed. Kuasa Cover does not depend on the payment rail, so it maps onto these as follows. This is a design mapping; nothing here is integrated with Visa or Mastercard.

| Card-network concept | Kuasa equivalent today | How cover attaches |
|---|---|---|
| A registered, verifiable agent identity | The agent's CIS-8004 entry (Verified by Concordium badge) | The policy names the agent's payer account and CIS-8004 token; a card-network agent id would be one more field on the policy |
| A signed request from the agent to the merchant | The payer proof header (`x-kuasa-payer*`), signed with the agent's account key, which the shop and the insurer verify | A shop that already verifies a card-network agent signature can hand the same verified identity to the insurer instead |
| A credential scoped to what the user allowed | The on-chain mandate (per-order cap, categories, merchants, expiry) and the owner-signed AP2 intent | The insurer prices and pays against that scope; for card payments the scope would come from the agentic token's limits |
| Dispute and chargeback after the fact | Kuasa claims with chargeback-style reason codes (AM10, AM20, WI10, ML10) and signed evidence | Kuasa pays the user within the published rules first; a card chargeback remains the merchant's route against the network |

What it would take: a receipt recorder that reads card authorisations instead of x402 settlements, and the network's agent id stored with the policy. The cover contract, assessor and pool stay as they are.

### Kuasa reason codes next to card dispute reason codes
Kuasa's codes were modelled on card dispute codes, so a claims handler, a merchant's dispute team or a regulator
can read them in familiar terms. The nearest card code is given for orientation only; Kuasa's rules (who pays,
what evidence counts) are its own and are enforced by the assessor and the cover contract.

| Kuasa | What went wrong | Who bears the loss | Nearest Visa code | Nearest Mastercard code | Evidence Kuasa requires |
|---|---|---|---|---|---|
| AM10 | the agent paid twice for one order | the agent's owner (insured) | 12.6.1 Duplicate Processing | 4834 Point-of-Interaction Error (duplicate) | two on-chain receipts from the same merchant, same amount, different payments, within 10 minutes; detected and filed by the insurer itself |
| AM20 | the agent bought outside the user's intent (e.g. prompt injection) | the agent's owner (insured) | 10.4 Other Fraud, card-absent (the closest: not authorised by the cardholder) | 4837 No Cardholder Authorization | the owner-signed AP2 intent and a merchant-signed delivery note for an item it does not list |
| WI10 | the merchant shipped another item | the merchant, paid first by the cover | 13.3 Not as Described | 4853 Cardholder Dispute (not as described) | merchant-signed delivery note: shipped differs from ordered |
| ML10 | the insured agent harmed a merchant | the agent's owner (insured), paid to the merchant | none: card rules protect the cardholder, not the merchant | none | one receipt and an incident on the mandate |
| (not covered) | goods never arrived | the merchant | 13.1 Merchandise/Services Not Received | 4853 (goods or services not provided) | left to escrow on purpose: Protocol-Level Locks hold the payment until delivery, so insurance does not price seller risk |

The last row is a choice, not a gap: escrow protects a buyer from a bad seller, Kuasa Cover protects the buyer from
its own agent. Covering non-delivery as well would make the premium carry every merchant's risk.

## Bring the user's limits from another payment protocol

The insurer already reads a user's AP2 Intent Mandate and refuses cover if the Kuasa mandate is broader. `@kuasa/cover` has the same mapping for three more protocols. Each adapter returns the scope `scopeFromAp2Intent` returns (merchant accounts, expiry, description), plus the spend caps these protocols carry, in minor units. `mandateOutsideScope(scope, mandate)` then says why the mandate is broader, or `null`. The rule is the same as for AP2: anything Kuasa cannot enforce is refused, never widened. No merchant list, no expiry, a merchant with no known Concordium account, or a cap in a currency other than EUR all mean no cover. These adapters are tested against the public spec shapes; none is wired to a live Visa, Mastercard or OpenAI service.

### OpenAI / Stripe Agentic Commerce Protocol (ACP)

`scopeFromAcpAllowance(allowance, merchantAccount)` reads the `allowance` of an ACP Delegate Payment request ([spec](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/blob/main/rfcs/rfc.delegate_payment.md)). `merchant_id` becomes the one allowed merchant, `expires_at` the expiry, and `max_amount` (minor units) both the per-order cap and the budget. ACP only has `one_time` allowances, and the user confirmed that checkout session, so the scope says a human confirms each cart.

### Visa Intelligent Commerce

`scopeFromVisaMandate(mandate, merchantAccount)` reads one mandate of a purchase instruction ([API reference](https://developer.visa.com/api-reference/visa-intelligent-commerce/post-vacp-v1-instructions.md)). `preferredMerchantName` (comma-separated) gives the merchants, `effectiveUntilTime` the expiry and `declineThreshold` the per-order cap. Visa names these fields but does not publish every unit: the adapter reads the threshold as a decimal amount and the time as Unix seconds. `merchantCategory` is not mapped; Kuasa's categories are its own.

### Mastercard Agent Pay

Mastercard's Agent Pay API reference is not public, but the Verifiable Intent format it uses is ([constraints](https://github.com/agent-intent/verifiable-intent/blob/main/spec/constraints.md), [credential format](https://github.com/agent-intent/verifiable-intent/blob/main/spec/credential-format.md)). `scopeFromMastercardIntent(intent, merchantAccount)` takes the verified, decoded mandates with the credential's `exp`. Allowed payees (or else allowed merchants) give the merchants, `amount_range.max` the per-order cap, `budget.max` the total, and the `line_items` ids become SKUs, so an owner-signed Mastercard intent can define outside-intent (AM20) cover the way an AP2 intent does. An immediate mandate (one fixed `payment_amount`) means a human confirmed the cart.

## Signed AP2 Cart Mandate as wrong-item (WI10) evidence

In AP2 the merchant signs the Cart Mandate: the cart it offered and the agent accepted. Kuasa's shop can sign it the same way it signs delivery notes, with the account that records the order's receipt on-chain: `signCartMandate(contents, merchant, key)` and `verifyCartMandate(cart, recorder, accountInfo)` in `@kuasa/merchant`. The cart's `id` is the order id; each line item's `label` is the item path. A claim can attach the cart in its evidence (`cart` in `ClaimEvidence`). The assessor then accepts WI10 only if the shipped item on the delivery note is none of the cart's line items (`shippedOutsideCart` in `@kuasa/core`). A delivery note alone still works as before; the cart makes "what was ordered" the merchant's own signed words.

## Show cover on a shop page

Embed the badge for the agent that is buying (its payer account):

```html
<iframe src="https://kuasa-explorer.vercel.app/?badge=4DRGyL6GkXQXs8CT7KovczM9SbwVgn8KsKAvQtFt4G4puhXKLc" width="360" height="48" style="border:0"></iframe>
```

It reads the cover contract and the insurer's circuit breaker in the visitor's browser and shows "Insured by Kuasa Cover · X of cover left", "agent paused by the insurer" or "Not insured by Kuasa Cover".

For a checkout page, where the merchant pays for the cover (package protection, for agent buyers):

```html
<div data-kuasa-checkout data-amount="24"></div>
<script src="https://kuasa-explorer.vercel.app/checkout.js" defer></script>
```

It asks the hosted insurer for the premium (`GET https://kuasa-live.onrender.com/price?amount=24`). The answer is binding for 15 minutes: `binding.terms` signed with Ed25519 by the key at `/facilitator/cover-key`. The widget shows "Order protected by Kuasa Cover" with what the cover pays for. One request, no cookies. The merchant's server buys the cover itself with a sponsor quote. To hold the shown price, it asks `GET /price?amount=…&merchant=<its sponsor account>&order=<order reference>` and sends that answer's `binding` (base64url of `{terms, signature}`) in the `x-kuasa-binding` header of `GET /cover/quote?sponsor=…&order=…&amount=…`: the quote then costs no more than the signed premium for exactly that merchant, order and amount, once, until it expires. The signed price holds the neutral rate only: loads on this agent or its merchants still apply, and a risk the insurer refuses is still refused.

**Selling Kuasa Cover as a coverholder (delegated authority).** A platform that runs many merchants' checkouts can bind Kuasa Cover at its own price, the way a Lloyd's coverholder binds a syndicate's. The insurer grants the authority in `packages/insurer/coverholders.json`, public at `GET https://kuasa-live.onrender.com/coverholders`: the platform's Ed25519 public key, which merchants, the largest order, the aggregate limit, a premium floor (a percentage of the order), the commission it earns, and until when. The platform signs the same terms as `/price` plus `"coverholder": "<its name>"`, and the merchant sends them in `x-kuasa-binding`. The insurer honours the price inside the authority and refuses it outside: under the floor, above the largest order, past the aggregate (open quotes count), past the date, for another merchant, or a second time. `GET /coverholders` also shows each platform's book: limits bound, premiums written, commission earned. On the hosted service `GET /cover/quote` is public for this case only: merchant-sponsored order cover, signed with the sponsor's key and bound to that action (`x-kuasa-payer-action: GET /cover/quote`); the merchant then pays at `GET /cover/buy?quoteId=…` over x402. The commission is paid from the pool every 10 minutes; a refunded premium claws its commission back from later ones. The coverholder's bordereau (every risk it bound, premium, refunds, commission) is at `GET /coverholders/<name>/bordereau`. The authorities and the products are pinned on each insurer's CIS-8004 entry (`kuasa:coverholders`, `kuasa:products`, the sha256 of the JSON; `scripts/pin-terms.ts`); `/coverholders` and `/products` show whether what they serve matches. Live run: `scripts/coverholder-demo.ts`.

## Resolution before dispute (refund-first, opt-in)

Like Visa RDR: when Kuasa Cover detects a duplicate payment at a shop on the same host, it first asks the shop to refund (`POST /rdr`, loopback only). The shop opts in with `KUASA_SHOP_RDR_MAX` (EUR, the largest refund it will make without a dispute), refunds each payment at most once and only within 10 minutes of the duplicate, with the memo `kuasa refund:<order>`. The insurer closes the detection only after it reads that transfer on-chain (to the agent's payer, at least the amount, the right memo, a refund not used before). Otherwise it files the claim as before.

## Independent delivery oracles (WI10 evidence)

A delivery oracle (a carrier, a tracking service) signs `{order, paymentTx, status: 'delivered' | 'not-delivered', at}` with its Concordium account: `signOracleReport` / `verifyOracleReport` in `@kuasa/merchant`. List the trusted oracle accounts in `KUASA_ORACLES` (comma-separated). The assessor uses only reports made after the order and at most 30 minutes old; the latest decides, two conflicting reports at the same time refuse the claim, "delivered" refuses it, "not-delivered" pays it.

## Run another insurer on the market

Any operator can join with the same contract module and service:

```sh
pnpm --filter @kuasa/scripts exec tsx provision.ts insurer2     # identity + accounts (#0 pool, #1 operator)
pnpm --filter @kuasa/scripts exec tsx allowlist.ts               # pool on the EUDemo allow list
pnpm --filter @kuasa/scripts exec tsx market-insurer.ts          # its own kuasa-cover v3 instance
PORT=4024 KUASA_PROFILE=insurer2 KUASA_COVER_INDEX=<index> KUASA_STATE_FILE=insurer2-state.json \
  KUASA_CAPITAL_FILE=capital2.json KUASA_INSURER_URL=http://localhost:4024 KUASA_PRICE_BPS=8500 \
  KUASA_WATCH_MS=30000 pnpm --filter @kuasa/insurer start
```

Agents only buy from insurers their owner allowed: the mandate's `merchants` must list the insurer's pool and its `recorders` the insurer's operator (`setup.ts --reissue <name>` after `market-insurer.ts`).

## Find insurers on-chain

`KuasaAgent.discoverMarket(rootToken, allowedPools)` reads `kuasa:market` from the first insurer's CIS-8004 entry, then each listed entry's `kuasa:insurer` (`name;cover;pool;operator;price;url;evm`), keeps only entries owned by the pool they advertise, and only pools the agent's mandate names. `KuasaAgent.fromDemoMarket(name)` builds a demo agent that way; `coverBuyBest` buys the cheapest offer, `coverBuySyndicated` splits a limit across free capacity.

## Owner rules

```http
POST /rules/<agent payer>          (x-kuasa-payer* proof signed by a policy holder)
{"maxSpendPerHour": "5000000"}     (0 removes the rule)
GET  /rules/<agent payer>
```

## Behind a public URL

Run a Cloudflare tunnel to a service and give it the URL, so signed requests addressed to the public origin are accepted: `KUASA_INSURER_PUBLIC_URL` (insurer) or `KUASA_SHOP_PUBLIC_URL` (shop). Console-only endpoints stay closed: they require a loopback connection with a `localhost` Host header.

## Sellers: check "insured" without learning the policy (Web3 ID)

Kuasa Cover issues each insured agent a Web3 ID credential (CIS-4 registry `<13239,0>`, schema at https://kuasa-explorer.vercel.app/credentials/insured-schema.json). A shop sends the agent a challenge and asks for a proof that `insurer` is in the market's insurers and `validUntil` is past today; the agent answers with a verifiable presentation, and the shop checks it:

```bash
curl -X POST https://kuasa-live.onrender.com/credential/verify -H 'content-type: application/json'   -d '{"presentation": <the agent's presentation>, "challenge": "<the challenge you sent>"}'
# {"valid":true,"issuedByKuasa":true,"status":["Active"],"challengeMatches":true,"proven":[...]}
```

Or in your own code with `verifyInsured()` from `scripts/lib/insured-verify.ts` (web-sdk `getPublicData` + `verifyPresentation`, no Kuasa server involved). The challenge is required: send the agent a fresh 32-byte value for each check, so an old presentation cannot be replayed. The shop learns that the agent is insured and by whom it may be, not which policy, how much cover or its claims history. The credential is revoked on-chain when the policy ends.

## Sellers: serve only insured agents, in one line
`requireCover()` from `@kuasa/merchant` is middleware for any Node HTTP or Express seller, including one behind an
x402 paywall (it runs before the 402):

```ts
import { requireCover } from '@kuasa/merchant';
app.use('/checkout', requireCover({ grpc, audience: 'https://shop.example' }));
```

The agent sends its payer proof (`x-kuasa-payer*`, signed with the paying account's key, addressed to this seller)
and its policy id (`x-kuasa-policy`). The middleware makes one standard CIS-2 `balanceOf` call on the cover
certificate contracts (Kuasa Cover `<13251,0>`, Kuasa Re `<13252,0>`; v5 policies: `<13242,0>`, `<13243,0>`; v3 policies: `<13120,0>`, `<13121,0>`): balance 1 means that account holds a live
certificate. Nothing from Kuasa's servers is trusted. The proof is checked on every request; only the on-chain
answer is cached (60 s). Checked live on 4 Dec 2026: Alice's agent with policy 9 passes, her cancelled policy 0 does
not. Tests: `packages/merchant/test/cover-check.test.ts`.

Without any policy id, in zero knowledge: `requireCover({ grpc, audience, proof: 'web3id' })` (or `'either'`). A request without a proof gets 401 with a one-time challenge in `x-kuasa-insured-challenge`; the agent answers with its "insured" Web3 ID presentation in `x-kuasa-insured-proof`, the middleware checks the challenge (single use, 5 minutes), the issuer (registry `<13239,0>`), the statement (insurer in {Kuasa Cover, Kuasa Re}, validUntil not past) and freshness. The agent side is `proveInsuredTo(url)` in `@kuasa/agent`, or the `prove_insured` MCP tool. Live: `GET https://kuasa-live.onrender.com/members`.

## Insured x402 facilitator

Prototype: a facilitator that insures every payment it settles. The seller points its x402 resource server at it instead of a plain facilitator; nothing else changes for the seller or the buyer.

- Verify and settle are the real `@x402/concordium` exact facilitator (the same one the shop runs in-process, same sponsor account paying the fee).
- On every successful `/settle` it prices cover for that payment with the hosted `GET /price` model (`quote` from `@kuasa/cover`, neutral inputs: 1.5% of the amount, minimum 0.10), and adds a signed cover record to the settle response under `extensions['kuasa-cover']`: `{ record: { coverId, premium, paidBy: 'merchant', merchant, payer, asset, amount, transaction, terms: { covers, limit, validUntil, insurer } }, alg: 'Ed25519', publicKey, sig }`. The resource server forwards the settle response to the buyer in `PAYMENT-RESPONSE`, so the buyer agent sees that the payment is insured.
- The merchant pays the premium. Where the hosted service holds the merchant's key (its own shop), the premium is transferred on-chain from the merchant to Kuasa Cover's pool (`GET /ledger`: `collected`) and Kuasa Cover books it as premium income. For any other merchant it is bookkeeping: each cover is recorded once (keyed by `coverId`, derived from the transaction, so a retried settle is not charged twice) in `.kuasa/insured-facilitator-ledger.json`, and `GET /ledger` shows what each merchant owes. No funds move.
- Records are signed with an Ed25519 key kept in `.kuasa/insured-facilitator-key.pem`. Its public key is served at `GET /cover-key` and in `/supported` (`kinds[].extra.kuasaCover`), so an insurer can check a record later and honour it.

Hosted: `https://kuasa-live.onrender.com/facilitator` (try `GET /facilitator/supported`). Run your own: `pnpm --filter @kuasa/scripts exec tsx insured-facilitator.ts` (port 4030, set with `PORT`). Endpoints: `GET /supported`, `POST /verify`, `POST /settle`, `GET /cover-key`, `GET /ledger`.

Seller:

```ts
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: 'https://kuasa-live.onrender.com/facilitator' }))
  .register(CONCORDIUM_TESTNET_CAIP2, new ExactConcordiumScheme());
```

Buyer, and an insurer checking a record:

```ts
import { decodePaymentResponseHeader } from '@x402/core/http';
import { coverOf, verifyCoverRecord } from '@kuasa/merchant';
const cover = coverOf(decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE')!));
const insured = !!cover && verifyCoverRecord(cover, FACILITATOR_COVER_KEY); // key from GET /cover-key
```

**Agent-to-agent service cover (SD10).** When one agent pays another for a service (an API call over x402) and the seller marks it so (`extra.kuasaService: true` in its payment requirements, after opting in once with `POST /facilitator/services` and a payer proof for its payTo account, and signing its settle calls with the same proof through `createAuthHeaders`), the cover also pays if the service never arrives. The seller confirms each delivery with `POST /facilitator/delivered { coverId }`, signed with a payer proof for its payTo account (`x-kuasa-payer*` headers, audience `https://kuasa-live.onrender.com/facilitator`). If no confirmation comes within 10 minutes of settlement, the buyer sends its signed cover record to `POST /facilitator/claim { cover }` with its own payer proof. Where the premium was collected on-chain (a merchant whose key the hosted service holds), the claim is paid from Kuasa Cover's pool; otherwise it is booked against the merchant (`reason: SD10`).

Any other seller prepays: it sends EUDemo to Kuasa Cover's pool with the memo `kuasa sd10 deposit` and registers the transfer at `POST /facilitator/deposit { tx }` (checked on-chain, credited to the sender). Each SD10 cover then takes its premium from the deposit and escrows the call's price there until the seller confirms delivery in time, when the price goes back to the deposit. An undelivered call is paid back to the buyer out of that escrow, never out of the providers' capital: a seller who buys its own call from a second account and never delivers only gets its own money back, less the premium. `GET /facilitator/ledger` shows each seller's deposit. An escrow that was never claimed goes back to the deposit when the cover ends, and the seller takes back what is left with `POST /facilitator/deposit/withdraw`, signed with a payer proof bound to that action (`makePayerProof(seller, signer, audience, Date.now(), 'POST /deposit/withdraw')`). Deposits and escrows are owed to sellers, so `/solvency` and underwriting capacity leave them out (`sellerDepositsExcluded`). Live run: `scripts/sd10-deposit-demo.ts`.

**Sell an insured agent API, step by step** (what `scripts/sd10-demo.ts` and `scripts/sd10-deposit-demo.ts` do live):

```ts
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { paymentMiddleware } from '@x402/express';
import { CONCORDIUM_TESTNET_CAIP2 } from '@x402/concordium';
import { ExactConcordiumScheme } from '@x402/concordium/exact/server';
import { makePayerProof } from '@kuasa/merchant';
const FAC = 'https://kuasa-live.onrender.com/facilitator';
const proof = () => makePayerProof(me.address, me.signer, FAC); // me: the seller's payTo account and its signer

// 1. once: opt in to SD10, then prepay premiums (EUDemo to Kuasa Cover's pool, memo "kuasa sd10 deposit")
await fetch(`${FAC}/services`, { method: 'POST', headers: { 'content-type': 'application/json', ...(await proof()) }, body: '{}' });
await fetch(`${FAC}/deposit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tx: depositTxHash }) });

// 2. point x402 at the insured facilitator, sign settle calls, mark the route as an agent service
const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: FAC, createAuthHeaders: async () => ({ settle: await proof() }) }))
  .register(CONCORDIUM_TESTNET_CAIP2, new ExactConcordiumScheme());
const accepts = { scheme: 'exact', network: CONCORDIUM_TESTNET_CAIP2, payTo: me.address, price: { amount: '200000', asset: 'EUDemo' }, maxTimeoutSeconds: 120, extra: { kuasaService: true } };
app.use(paymentMiddleware({ 'GET /translate': { accepts, description: 'translate a page', mimeType: 'application/json' } }, server));

// 3. after serving each paid call, confirm it within 10 minutes (the coverId is in the settle response)
await fetch(`${FAC}/delivered`, { method: 'POST', headers: { 'content-type': 'application/json', ...(await proof()) }, body: JSON.stringify({ coverId }) });
```

The buyer's agent changes nothing: its x402 client gets a signed cover record in `PAYMENT-RESPONSE` and, if the call never arrives, claims with `POST /facilitator/claim { cover }`. `GET /facilitator/ledger` shows the seller's deposit, premiums and escrows; `POST /facilitator/deposit/withdraw` takes back what is left.

**Products.** `GET https://kuasa-live.onrender.com/products` lists what Kuasa Cover sells (`packages/insurer/products.json`, a light product builder in the spirit of Etherisc): `standard` (AM10, AM20, WI10, ML10), `duplicates` (AM10 only, 40% cheaper, up to 50 EUDemo) and `merchant` (WI10, ML10). Ask for one with `GET /cover/quote?...&product=duplicates`; a claim whose reason code the product does not cover is rejected. Each insurer has its own appetite in the same pinned file (`insurers`, `rates`): Kuasa Re (`/products?insurer=re`) writes `duplicates` at half the standard rate, since it specialises in the parametric cover the insurer files itself, and does not write `merchant` at all, so an agent comparing quotes gets a real choice, not one price list twice.

**Why this price, and how to lower it.** Every quote factor that raises the premium carries `howToLower` (Stripe Radar style), for example "lower maxPerOrder in the mandate" or "post an operator bond of 10 CCD or more". An agent's risk inputs, read from the chain, are public too: `GET https://kuasa-live.onrender.com/risk/<account>` (paid claims and the experience multiplier) and `GET /record/<account>` (policies, claims paid, live cover), so a merchant can use Kuasa's view of an agent without buying cover.

Pure logic (record, signature, attach): `packages/merchant/src/insured-facilitator.ts`, tests in `packages/merchant/test/insured-facilitator.test.ts`. Not yet built: on-chain cover for these records (the insurer honours them off-chain against the key), charging the ledger to the merchant, and claims that cite a `coverId`.

## Next to another team's gateway: Ordra (7 Dec 2026)

[Ordra](https://ordra.adewaleagboola444.workers.dev/), another Trusted Agents entry, gates an API on an agent's Concordium badge (CIS-8004 token, registry, card hash). One of Kuasa's insured agents, token 1262 (`JyP9YNuoGBRd7KGU5Zbf6`, owner `4Wmdhh…`), passed it: `allow`, with Ordra's audit chain intact. The two compose: Ordra decides whether an agent may call, Kuasa pays if a paid call goes wrong. A gateway that also wants "insured" can verify Kuasa's Web3 ID credential in zero knowledge (`POST https://kuasa-live.onrender.com/credential/verify`).
