# Kuasa Cover: path to production

What it takes to go from this testnet build to insured agents buying real goods on mainnet.

## 1. Swap the stand-ins for what Concordium is shipping

Kuasa Cover was built against interfaces, so each testnet stand-in has a named replacement.

| Today (testnet) | Production | Roadmap item | Code seam |
|---|---|---|---|
| Pool in an insurer treasury account; the cover contract keeps the books | Pool in a **Protocol-Level Lock (Enhanced)**, released only when `kuasa_cover.claimsAuthorized(claimId)` returns true | PLL Enhanced, Mar 2027 | `claimsAuthorized` already exists and is tested |
| Owner's Verify & Access proof referenced by the mandate | **Agent IDP** credential presented by the agent | AI Agent IDP, Nov 2026 | `IdentitySource` (`packages/merchant/src/foundations.ts`) |
| Budget in the `kuasa-registry` contract | Agent funds in a **Simple Lock** with recipients, token, expiry and amount | PLL Simple, Jan 2027 | `SpendControl` |
| Premium factors: mandate, proofs, history | Add **KYCaaS**, **AML on demand** and **liveness** results as factors | Feb–Mar 2027 | `RiskInput` in `packages/cover/src/risk.ts` |
| Owner actions are signed in the owner's own Concordium Wallet: on [owner.html](https://kuasa-explorer.vercel.app/owner.html) an owner registers an agent (CIS-8004, built by the hosted registry MCP), proves 18+ and EU residency bound to that agent, signs a Kuasa mandate and revokes it. Each is a sponsored transaction: Kuasa builds it, signs as sponsor and pays the fee; the wallet signs as sender. The console's prepared transactions remain for scripted owners | The same flow from Dfns or the ID App for owners who do not use the browser wallet | Live | `scripts/lib/owner-tx.ts`, `/owner/prepare` |
| Auto-pay limit 10 EUDemo, 2-minute objection window, set by the insurer | Limit and window per policy, written to the cover contract so the holder can see them | Live | `autoPayLimit` / `autoPayDelayMs` in `InsurerDeps` |
| AP2 IntentMandate mapped to a Kuasa scope (library) | Insurer quotes directly from an AP2 Intent Mandate + Kuasa budget | AP2 adoption | `scopeFromAp2Intent` (`packages/cover/src/ap2.ts`) |
| Objections need only a signature from a party to the claim (rate-limited) | UMA-style bonded objections, plus Kleros-style appeal courts for disputed decisions | Live (unbonded) | `InsurerService.object` |
| Capital ledger kept by the insurer, deposits verified on-chain | Pool and provider shares in a Protocol-Level Lock / vault contract with on-chain accounting | Live (off-chain ledger) | `packages/insurer/src/capital.ts` |
| EUDemo (test euro) | **EURQ** (MiCA, Quantoz) or another regulated euro PLT | Live | one env var (`KUASA_ASSET`) |
| Keys in local files | Owner: Concordium wallet / **WDK** inside the app. Agent and insurer: **Dfns** wallets-as-a-service (MPC) or **Concordium Signer** | WDK v2/v3, Concordium Signer Feb 2027 | `Wallet` signer abstraction in `packages/chain`. Before Concordium Signer ships, the insurer treasury and operator keys are the first to move to a YubiKey through `ccd-signer` (ccd-agent-kit, released; see §9) |
| Agent Cards on GitHub Pages with valid badges | Cards on the operator's own domain (same pinning flow) | Live | `scripts/badges.ts` |

## 2. The insurance side

- **Carrier.** Kuasa acts as the technology layer and MGA. A licensed **fronting insurer** carries the risk and holds the regulatory licence (EU: Solvency II; distribution under the IDD). Kuasa provides underwriting data, policy administration, claims evidence and payouts.
- **Pricing.** Today's rules are transparent; the base rate already reads Kuasa's own claims book (Bühlmann credibility; Kuasa's own demo runs are shown but excluded, so it prices from every other policyholder) and every premium carries the policy's chain fees at the on-chain `euroPerEnergy` rate. In production that book grows with real policyholders and its credibility with it. The inputs stay the same and verifiable: mandate tightness, proven attributes, on-chain receipts and incidents, owner type (LEI businesses).
- **Claims.** The assessor only recommends; a human claims handler decides (EU AI Act and insurance conduct rules). Every decision is anchored (`registerData`), which gives Art. 12 record keeping without putting personal data on-chain.
- **Evidence.** Each claim carries a reason code modelled on card chargebacks (AM10 duplicate, AM20 outside the user's intent, WI10 wrong item, ML10 merchant loss) and an evidence document whose hash is the claim's on-chain `evidence`. Wrong items are proven by the merchant's delivery note, signed by the account that recorded the receipt; outside-intent purchases by an AP2 intent the owner signed. In production the delivery note comes from the merchant's fulfilment system (pick/pack scan), signed by the same recorder key.
- **Prevention.** The insurer follows every finalized block, detects duplicate orders on insured agents and publishes a purchase hold that every `KuasaGuard` honours until the owner resumes the agent. In production the hold rules widen to spend velocity and anomaly scores.
- **Fraud.** Claims need on-chain receipts, so the most common fraud (claiming orders that never happened) is rejected automatically. Repeat offenders go to the lawful identity-disclosure process via the identity provider and **Privacy Guardians**. The insurer never stores identity documents.
- **Scope.** Kuasa covers the agent's own mistakes inside its mandate, wrong or counterfeit goods, and third-party loss to merchants. **Non-delivery is left to Concordium's Protocol-Enforced Escrow.**

## 3. Distribution

- **Agents:** an MCP server (any MCP client) is already in this repo. Next come plugins for AgentKit, LangChain and ElizaOS, so an agent can buy cover with one tool call.
- **Merchants:** `KuasaGuard` plugs into any x402 resource server. A merchant sets `minCover` per product; that one line makes insured-only selling possible for regulated goods.
- **Owners:** a white-label cover screen inside the owner's wallet app (WDK), with the console's revoke, publish and claims views.

## 4. Business model

- **Premium share:** the MGA commission on every premium (a typical market range is 10–25%).
- **Merchant fee:** an optional fee for the guard plus merchant-loss cover (Approach C in the design), comparable to a card chargeback-protection fee.
- **Fees are sponsored and predictable.** Concordium fees are pegged to EUR, about a cent per transaction. A policy costs 1 x402 payment, 1 receipt, 1 `issuePolicy` and 1 metadata update. A claim costs 1 sponsored filing, 1 assessment, 1 decision, 1 payout and 1 `recordPayout`. Audit anchoring is one `registerData` per minute of activity, not per decision.

## 5. Mainnet checklist

1. Deploy `kuasa-registry` and `kuasa-cover` on mainnet. CIS-8004 on mainnet is `<10082,0>` (CIS-8 is `<10081,0>`).
2. Replace EUDemo with the production euro PLT; run the issuer's allow-listing for the treasury and for merchants.
3. Move the pool into a PLL (Enhanced) once live. Until then: a treasury with multi-signature controls and daily reconciliation against `paidOut` on the contract.
4. Persist service state in a database instead of local JSON files, and run the insurer as a stateless replicated service with a single claims-decision queue.
5. Fronting-carrier agreement, policy wording, claims-handling procedure and a DPIA (no personal data on-chain; ZK proofs only).
6. Security review of both contracts and the guard. Bug bounty.
7. Contract hardening deferred on testnet to keep the recorded evidence valid (enforced off-chain today by the assessor and service): distinct orders per duplicate claim, one policy per premium transaction, one claim per order across all policies of a mandate, `agent_token` checked against the mandate, and a bounded per-payer policy index.

## 6. Adopted from elsewhere

Ideas from other insurance, dispute and agent-trust systems, built into Kuasa Cover. "Live" means it ran on testnet (see docs/TESTNET.md); "tested" means unit or contract tests only, because testnet time cannot reach it yet.

| Idea | From | In Kuasa | Status |
|---|---|---|---|
| Bonded objections | UMA Optimistic Oracle | `objectClaim` is payable: the objector locks 1 CCD; returned if the claim is rejected, forfeited to the pool if not | Live (contract v3) |
| Operator bonds and slashing | EigenLayer-style restaking | `postBond` by the agent payer or a policy holder; slashed into the pool when a claim the agent side filed is marked fraud; locked until every policy of the agent is past its claims window; bonded agents get a 0.9 premium factor | Bond and discount live; slashing tested |
| Fully parametric claims | Etherisc | `fileClaimFor`: the insurer files the duplicate it detected for the agent and assesses it at once | Live |
| Per-policy terms | – | `setTerms` stores a policy's auto-pay limit, window and the owner-signed AP2 intent hash; only stricter values apply; agents with incidents get half the automatic limit | Live |
| Appeal panel | Kleros | Independent juror accounts (`KUASA_JURORS`, never a party to the claim) vote on appeals with a signed request; a majority decides like a human would. Jurors must hold capital in the pool (default 5 EUDemo, Nexus-style assessors); a juror who votes against the verdict pays 1 EUDemo of it to the jurors who voted with it (Kleros coherence), and its stake cannot leave while its appeal is open. The demo panel is two testnet accounts; production uses a juror pool or a Kleros court | Panel live (v3 claim #2: an appeal the two jurors rejected); stakes tested. On testnet three jurors stake pool capital (teen #0: 6 EUDemo, teen #1 from its earlier deposit, the investor: 90 EUDemo) |
| Risk-specific staking | Nexus Mutual | Capital may back one class (`kuasa capital:AM|WI|ML`): first loss for that class, 1.5x premium weight | Live (the shop backs wrong items) |
| Portable reputation | ERC-8004 Reputation Registry | `erc8004-feedback` A2A skill: claim outcomes as ERC-8004 feedback with a pointer to the claim on Concordium; `scripts/erc8004-post.ts` registers the agent in the official ERC-8004 Identity Registry on Ethereum Sepolia and the insurer (its own EVM key) posts each outcome to the Reputation Registry, with the feedback file published and its keccak256 as `feedbackHash` | Live on Ethereum Sepolia: Alice's agent is agentId 11449, 13 feedback entries |
| Per-order risk scoring | Stripe Radar | Order velocity from the insurer's on-chain watcher raises per-order premiums (x1.25 per order beyond two in the window, up to x2) | Live |
| Merchant-paid cover | "Free shipping" | The shop pays the per-order premium; only the sponsor may pay that quote, and refunds or givebacks go back to it | Live |
| Underwriting capacity | Fully collateralised cover (Nexus Mutual capacity) | A quote is refused when its limit plus every live limit (all cover contracts) exceeds the pool; re-checked when the premium is paid. Capital providers add capacity | Live: on 21 November the pool (172.98) no longer covered live limits (173.00) and new period cover was refused; after the shop added 30 EUDemo of capital the same quote was sold |
| Credibility-weighted experience rating | Bühlmann credibility (actuarial) | One factor replaces the old "+20% per claim" and "claim-free" rules: 50·(1 + paid claims)/(orders + 50), x0.7 to x2, so a claim weighs more the fewer orders back it | Tested (prices every quote) |
| Spend surge | Stripe Radar (amount velocity) | Per-order cover costs x1.25 when the window's spend plus this order exceeds twice the mandate's per-order cap; with order velocity at most x2 | Tested |
| Compelling evidence | Stripe Compelling Evidence 3.0 | Each claim records how many earlier orders on the mandate nobody disputed; for AM20 ("the agent did not mean to buy this"), two or more qualify and the human deciding sees it | Tested |
| Escalation | UMA's DVM behind the optimistic oracle | The panel decides an appeal once; appealing the panel's decision goes to a human at the insurer | Tested |
| Buyer-chosen terms | – | `maxAutoPay` on the quote: the buyer can lower the automatic payout limit (0 = a human on every claim); it is written on-chain with `setTerms` and honoured off-chain too; it can never loosen the rule | Tested |
| Content-addressed evidence | IPFS-style content addressing | Evidence documents are published at `evidence/<sha256>.json` next to the explorer, only when the hash equals the claim's on-chain `evidence`; the claim timeline links them | Live (v3 claims #0 and #1) |
| Capital tranches | Sherlock / Risk Harbor | Memo `kuasa capital:junior`: junior capital takes claim losses of every class after the class capital and before everyone else (senior), and earns premiums at 1.5x weight; refunds and givebacks are not loss layers | Tested |
| Insured badge | "Verified by" trust seals | `kuasa-explorer.vercel.app/?badge=<agent payer>` renders "Insured by Kuasa Cover · X of cover left", "agent paused" or "not insured", read from the cover contract and the circuit breaker in the visitor's browser, so a shop cannot fake it | Live |
| An insurance market | Etherisc GIF (many operators, one framework), Nexus Mutual v2 (pool managers price their own capacity) | A second insurer, Kuasa Re, runs its own instance of the same kuasa-cover v3 module (`<13108,0>`) with its own operator, its own pool and its own price (`KUASA_PRICE_BPS`). The agent asks every insurer its mandate names and buys the cheapest offer; an insurer out of capacity simply drops out. The shop adds period cover from all insurers up (co-insurance). An "other insurance" rule makes each insurer read the others' books so one loss is paid once. The owner decides which insurers the agent may pay: their pools and operators are in the mandate | Live (teen agent: Kuasa Cover out of capacity, Kuasa Re sold policy Re #0) |
| Syndicated cover | Nexus Mutual v2 capacity allocation, Lloyd's following market | When no insurer can carry a limit alone, the agent fills each insurer's free capacity (pool minus live limits, from its public /solvency) cheapest first; each share is that insurer's own policy | Live (Bob: 90 EUDemo split 80.36 Kuasa Re + 9.64 Kuasa Cover) |
| Contribution between insurers | Co-insurance "other insurance" clause | Each insurer pays only the part of the verified loss (the receipt) that other insurers have not paid or approved for the same agent, checked at assessment and again right before money moves; one loss is paid once, and every syndicated share still pays | Tested |
| On-chain market directory | Agent registries (ERC-8004 / CIS-8004) | Each insurer describes itself on its own CIS-8004 entry (`kuasa:insurer`: contract, pool, operator, price, URL, EVM address), written by the pool that owns the entry; `kuasa:market` lists them. Agents discover insurers from the chain and keep only self-attested ones their mandate allows | Live |
| "Insured" as a verifiable credential | W3C verifiable credentials, Concordium Web3 ID | Kuasa Cover is a Web3 ID issuer: a CIS-4 registry (`<13239,0>`; the first one `<13236,0>` still verifies) holds an "insured" credential per policy, its attributes committed and signed by the issuer key; the agent proves to a shop, in zero knowledge, only that a market insurer covers it past today. Revoked on-chain when the policy ends | Live (Alice's agent, policy #9: issued, proven, verified; tx `44f49fe0…`) |
| Reinsurance between insurers | Lloyd's quota share, Swiss Re treaty bordereaux | Treaty `qs20`: Kuasa Cover cedes 20% of every policy from #9 (written 4 Dec 2026) to Kuasa Re, its premium (less a 25% ceding commission for writing the business) and its paid claims. Once a day the balance owed to date, less what earlier settlements moved, is paid as one EUDemo transfer between the two pools (memo `kuasa reinsurance:qs20`); both insurers book it into their capital ledgers (money in as premium for their providers, money out shared like a payout). The treaty, the running bordereau and every settlement are public at `GET /reinsurance` | Live (first settlement: Kuasa Re paid Kuasa Cover 0.54 EUDemo for its share of claims 16 and 17, tx `aa63e003…`) |
| Reputation priced across chains | ERC-8004 Reputation Registry | An agent links its ERC-8004 identity both ways (`kuasa:erc8004` on its CIS-8004 entry, `kuasa:cis8004` on Ethereum). Insurers read feedback only from insurers on the market directory, never their own, and price it (70 neutral, x0.85 to x1.3). Paid claims are posted to ERC-8004 automatically | Live (Kuasa Re prices Alice x1.17 from Kuasa Cover's outcomes; v3 claim #3 posted unaided) |
| Owner rules | Stripe Radar rules | A policy holder signs a spending limit per hour; above it the insurer's block watcher pauses the agent through the circuit breaker every shop honours | Live (Bob: 5 EUDemo/h, paused after a 24 EUDemo bottle) |
| Payee vetting | vet402 (another team's payment guard on Concordium) | The insurer maps each merchant the mandate allows to its Agent Registry entry (`agents_by_owner`) and asks vet402 whether it delivers: all vetted as delivering x0.9, any failing x1.25 with the reason, unproven or unreachable unchanged. Guards stop a bad payment before it happens; Kuasa prices and pays for what still gets through | Tested; live in quotes |
| Owner alerts | ntfy / push notifications | The policy holder sets an ntfy.sh topic with the same signed `POST /rules/:payer` (`{"notify": "<topic>"}`); the insurer posts when it pauses the agent and when it pays a claim. Fixed host, never a user-supplied URL | Tested |
| An open, bonded insurer registry | EigenLayer operator registry | `kuasa-market <13253,0>` (v7 code; `<13244,0>` before v5.1): any insurer joins from its pool with a CCD bond (100 CCD on testnet), leaving takes 7 days; anyone can slash an insurer that approved a claim and left it unpaid, by the claim's size (read from the policy: amount less deductible, within the limit left), paid to the claimant after the panel's 10-minute veto window; fast releases are capped per insurer | Live (claim 4 on Kuasa Re: flag, slash, release in 21 minutes) |
| Record keeping per agent | EU AI Act Article 12, payment-network dispute files | `GET /audit-record?payer=` on the hosted service: every policy and claim of one agent with who decided it (contract rules, a human, the panel) and the transaction behind each step, with the record's SHA-256 | Live |
| Merchant record in every quote | Bühlmann credibility, card-network merchant monitoring | The insurer counts, per merchant (its canonical account), the orders it saw on mandates it covers, the refunds the merchant made first and the wrong items upheld against it, and prices the riskiest merchant a mandate may pay (`merchantRisk`, smoothed toward the pool, so a new merchant is neutral) | Live |
| Collusion scoring | Card-network collusion rings, Nexus claim assessment | A duplicate pair that concentrates one agent's duplicates at one merchant, or repeats in bursts, goes to a human instead of the automatic payout (`detectCollusion`) | Live |
| Unbiased juror draw | Kleros sortition | Stake-weighted draw seeded by the claim, its receipts and the last finalized block hash at the draw, a block that did not exist when the claimant chose its orders | Live |
| Proof of reserves on-chain | Merkle-sum proofs of reserves (exchanges) | The Merkle-sum root of the capital ledger is anchored on the v5.1 cover contract (`anchorReserves`), re-anchored within 10 minutes of any change; any provider checks its leaf against it | Live |
| Product builder | Etherisc GIF products | `products.json`: what each product covers (reason codes), its rate and largest limit; quotes take `product=`, claims outside its reason codes are rejected; each insurer writes its own subset at its own rates (Kuasa Re: duplicates at 50%, no merchant cover) | Live (`GET /products`, `?insurer=re`, pinned on-chain as `kuasa:products`) |
| Price explanations | Stripe Radar risk insights | Each factor that raises a premium says how to lower it (`howToLower`); an agent's risk and record are public (`/risk/<account>`, `/record/<account>`) | Live |
| Prepaid SD10 for any seller | Escrow, Sherlock-style seller collateral | Sellers whose key the host does not hold prepay premiums into the pool; each SD10 cover also escrows the call's price, so non-delivery is paid from the seller's escrow, not the providers' capital | Live (`scripts/sd10-deposit-demo.ts`) |
| Coverholders (delegated authority) | Lloyd's coverholders and binding authorities, MGAs | A partner platform binds cover at its own signed price inside the authority the insurer granted (merchants, largest order, aggregate limit, premium floor, expiry); it earns a commission on what it writes, paid from the pool every 10 minutes (memo `kuasa commission:<name>`) and booked as a cost the providers share, both public at `GET /coverholders`; refunds claw commission back; a Lloyd's-style bordereau per coverholder; the authorities' sha256 pinned on the insurer's CIS-8004 entry (`kuasa:coverholders`) | Live (demo coverholder `demo-marketplace`, `scripts/coverholder-demo.ts`) |
| Withdrawal queue under the SCR | Nexus Mutual, Lloyd's funds at Lloyd's | A withdrawal that would leave live exposure uncovered is queued, not refused: FIFO, one entry per provider, the head paid what fits as exposure runs off, still earning and taking losses until paid | Live (`POST /capital/withdraw`, queue on `GET /capital`) |
| Payout SLA | Insurance claims service levels | `GET /sla`: p50/p95 time from assessment to payout, open claims past 24 h, and the premium credit a late payout owes (10% per started day) | Live (credits computed, not yet paid automatically) |
| Subrogation | Insurance subrogation | A paid wrong-item claim (WI10) opens a demand on the merchant that recorded the order, due in 7 days; `GET /subrogation` shows demands and the recovery rate | Live (demands booked; recovery is off-chain) |
| Watch alerts beyond duplicates | Card fraud rules | Price spike (an insured agent paying a merchant over 3x its usual price) on `GET /alerts`; overspend and non-delivery triggers exist in `@kuasa/cover` | Price spike live; the other two need mandate caps and a delivery feed |
| Insured x402 payments, agent to agent | x402 facilitators, package protection | The hosted facilitator (`/facilitator`) settles x402 payments and signs a cover record for each; for a service bought by one agent from another (SD10), the seller confirms delivery with its account's proof, and an unconfirmed payment becomes a claim after 10 minutes | Live: premiums collected on-chain and an SD10 payout from the pool for the hosted seller (TESTNET.md); bookkeeping for sellers whose key the host does not hold |
| Binding checkout quote | Package protection at checkout | `GET /price` returns a quote signed with Ed25519, binding for 15 minutes; the checkout widget shows until when the price is held | Live |
| Monitoring | On-call alerting | The keeper workflow runs `scripts/monitor.ts` every 15 minutes: it fails (and GitHub notifies the maintainers) if an insurer is insolvent, under its SCR, or its reserves root is not anchored | Live |
| Cover you can show | Nexus Mutual cover NFTs | `kuasa-certificate`: a CIS-2 token per policy whose balance is read live from the cover contract (1 while live, 0 once cancelled, expired or used up), not transferable; any CIS-2 wallet or explorer can show an agent is insured without asking Kuasa | Live (`<13120,0>`, `<13121,0>`) |
| Premium giveback | Lemonade | 10% of the premium back when a policy ends with no claim | Live: four paid on testnet, 22 November (TESTNET.md) |

Done since: slashing tied to an on-chain proof that an approved claim went unpaid (kuasa-market reads the insurer's own cover contract; the penalty waits in escrow that the 2-of-3 juror panel can veto). Still open: independent operators (see below), a real (larger) juror pool, the pool itself under protocol control (EUDemo is a protocol-level token, and as of protocol 9 only accounts hold and transfer PLTs, so a smart contract cannot hold the pool; the Protocol-Level Lock that would escrow it is on Concordium's roadmap. Today the pool is the treasury account plus an off-chain ledger, with every flow on-chain and the ledger audited), insurers beyond the two on testnet (each needs its own allow-listed pool account), and the card-network agent protocols ([docs/INTEGRATIONS.md](INTEGRATIONS.md#card-network-agent-protocols-visa-trusted-agent-protocol-mastercard-agent-pay)).

## 7. From one operator to many

On testnet one team runs every role, so the mechanisms can be shown end to end. What each role needs before mainnet:

| Role | Testnet | Mainnet |
|---|---|---|
| Insurers | Kuasa Cover and Kuasa Re, both run by us | Any licensed carrier or MGA registers on kuasa-market with a bond; the registry already accepts anyone whose cover contract runs the audited module and names its own pool |
| Jurors | Three keys held by us (teen #0, teen #1, investor #0) | Staked jurors from outside the team: insurers, merchants, owners' associations; the panel account re-keys to them with `UpdateCredentialKeys`, no contract change |
| Capital providers | The investor persona | External depositors in the junior and senior tranches |
| Keeper | GitHub Actions cron with a testnet key | Any account: every keeper call (settle, flag, slash, release) is permissionless |
| Merchants | The demo shop | Shops that install the guard middleware |

## 8. Security review of kuasa-cover (22 Nov)

An independent review of `contracts/kuasa-cover` found no critical issue: status moves are final, a claim cannot be paid twice, payouts never exceed the policy limit, and state is updated before every transfer. Its findings, and what was done:

| Finding | Status |
|---|---|
| A payout could exceed the claimed amount, using up cover other claims need | Fixed in code: `recordPayout` caps at the claim |
| With the policy limit used up, an approved claim could never close, so kuasa-market could slash an honest insurer for it | Fixed in code: a zero payout closes it once the limit is exhausted |
| A merchant's bogus MerchantLoss claim marked fraud would slash the agent's bond | Fixed in code: only fraud by the payer or holder costs the bond |
| `recordPayout` is the operator's statement: a token payout cannot be checked by the contract, so an insurer could record a token payment to avoid the unpaid-claim slash | Open until the pool sits in a Protocol-Level Lock released by the contract (section 1). A floor at the claimed amount is not used because contribution between insurers legitimately pays less |
| Objection bonds are released only when the claim is decided; objections are not limited per account | Fixed in v4 `<13233,0>` (deployed, shown live): one objection per account, each further objection on a claim locks twice the bond (at most 8, price on `objectionBondFor`), and objectors take their bond back if the claim is undecided 14 days past its window. Follow-up from a later review: an objected claim can no longer be re-assessed, which would have let the operator move that 14-day deadline (in source with a test; the deployed `<13233,0>` predates it and gets it at the next deployment) |
| Order hashes are not checked against receipts at filing | Open by design for now: kuasa-registry keeps a receipt count, not receipts by order, so the contract cannot look an order up. The assessor checks every order against its on-chain receipt event, and a claim with no matching receipt is rejected as having no evidence and counted against the claimant. A registry v2 with receipts by order would let the cover contract check at filing |
| The first poster of an agent bond owns it | Mitigated since v3: only the agent payer or a holder of one of its policies may bond it, and both are accounts of the same verified person |

All of these ship in kuasa-cover v4, deployed on testnet as `<13233,0>` (27 contract tests pass). The hosted insurers have since moved to v5 (`<13240,0>`, `<13241,0>`: v4 plus escalating disputes, the bond doubling each round, 3 rounds then a decision), with kuasa-market v7 `<13244,0>` (an allow-list of cover modules) and certificate v2 `<13242,0>`/`<13243,0>`. The v3 instances stay readable: their live policies keep paying, and their history still prices new cover. A later security review found that on deployed v5 the side that may counter could also object, and that sybil objections (extra recorders on an owner's own mandate) could spend the 8-move cap so the last counter went unanswered and the claim could still be approved automatically. `autoApprove` is operator-only, so the hosted insurer now reads `dispute` first and sends any claim at the cap to a human (test in `service.test.ts`); v5.1 (no objections from the claimant side, no automatic approval at the cap, the proof-of-reserves root anchored on the cover contract; 34 contract tests) is now live: Kuasa Cover `<13249,0>`, Kuasa Re `<13250,0>`, certificates `<13251,0>`/`<13252,0>`, market `<13253,0>`. The v5 and v3 books are still read and still pay.

## 8b. kuasa-market v6: known limits (review of 23 Nov)
- The fast-release budget (10 CCD per insurer per exit delay) is a fixed window, so across a window boundary up to
  twice the cap can be released fast. Bounded (20 CCD of a 100 CCD bond) and still behind the panel's veto window.
- A vetoed slash does not give its amount back to the insurer's fast-release budget. This errs on the safe side
  (less is released fast, never more). A sliding window or refilling budget replaces both in the mainnet contract.

## 9. Concordium roadmap Kuasa plugs into (checked 22 Nov 2026)

| Roadmap item | Status (concordium.com/roadmap, blog) | What changes for Kuasa |
|---|---|---|
| Protocol-Level Locks, Simple | January 2027 (moved from July 2026) | Agent budgets move from `kuasa-registry` bookkeeping into a lock the protocol enforces |
| Protocol-Level Locks, Enhanced (contract-authenticated) | March 2027 | Each pool sits in a lock released only when `kuasa_cover.claimsAuthorized(claimId)` is true: the EUDemo payout becomes contract-enforced, like the CCD bonds already are |
| Agent-assisted Verify & Pay | roadmap (January 2027) | The agent proves it is authorised and pays in one step; Kuasa's mandate proof and x402 premium collapse into that one confirmation |
| AI Agent IDP / Concordium Agent ID Service | roadmap (Dec 2026): agents get a verified Concordium identity and make ZK proofs on their own, without a human in the loop | The agent presents its own credential at quote and at the shop; it replaces the owner's headless proof as the underwriting input, and the owner proof remains for the mandate |
| Human Consent Request | roadmap (Nov 2026): merchants or agents request a human's consent, the approval anchored on-chain | Claims above the auto-pay limit and appeals already wait for a human; the owner's approval of a large claim, of resuming a paused agent and of raising a mandate becomes a Human Consent Request instead of a console click, verifiable by anyone |
| `ccd-agent-kit` (official, live) | released (CLI and MCP: chain client, signer with YubiKey/hardware keys, identity manager) | Insurer treasury and operator keys move from JSON key files to `ccd-signer` with hardware keys; the operator runbook uses its MCP tools |
| Tether WDK wallet module, Dfns | WDK 0.1.0 beta; Dfns supports Concordium | Self-custodial (WDK) or institutional (Dfns) wallets for agent owners and insurers instead of demo key files |

Already done on testnet from the same official stack: CIS-8004 `agentWallet` bound for every agent and
enforced by the shop and both insurers; the Verify & Access V1 flow completed with Verification Audit
Anchors; Agent Cards built with the registry's `build_agent_card` (badge valid, card hash matches on-chain).
