# Final submission: paste-ready answers (Checkpoint 2)

The deadline is Thu 10 Dec, 06:59 GMT+7 (9 Dec, 23:59 UTC).

## Description
Kuasa Cover is insurance for AI agent commerce, on Concordium. Payment guards stop a bad payment before it happens; Kuasa pays when one gets through. Escrow protects you from bad sellers. Kuasa Cover protects you from your own agent.

Judging guide (five minutes, keyless verification of every transaction): https://github.com/PugarHuda/kuasa/blob/main/docs/JUDGING.md

**The problem**
- AI agents now pay on their own. When one orders twice, buys the wrong item or harms a merchant, nobody carries the loss.
- Shops cannot tell an accountable agent from an anonymous script.

**How it works**
1. **The owner verifies once.** Concordium ID plus a Verify & Access ZK proof (18+, EU resident) bound to one agent, with a signed mandate: budget, per-order limit, merchants, expiry.
2. **The agent insures itself.** It buys cover over x402 in EUDemo (a PLT), priced from on-chain facts and its own claims history.
3. **Shops check before taking payment:** mandate, proof, CIS-8004 badge, and that the order is insured.
4. **Claims are paid from on-chain evidence.** Small claims pay automatically after an objection window, under rules the cover contract enforces; larger ones go to a human.
5. **Prevention:** the insurer watches every block and pauses an agent that pays twice, or breaks a rule its owner signed, at every shop.

**What is live on testnet** (every step with its transactions: https://kuasa-explorer.vercel.app/evidence.html)
- A real Claude agent with only the Kuasa MCP tools was refused, insured itself, bought, then found a double charge and filed the claim.
- Two insurers in an open, bonded registry. An agent compares quotes on-chain and splits a large limit across them (Bob's 90 EUDemo: 80.36 + 9.64). Each loss is paid once.
- An insurer that approves a claim and does not pay loses part of its bond to the claimant. Anyone can trigger it, no arbiter needed. The penalty sits in escrow, and a 2-of-3 juror multisig account can veto self-dealing (done live: one key was rejected by the node, two went through).
- Paid claims are posted to the agent's ERC-8004 reputation on Ethereum Sepolia, and another insurer prices from it (x1.17 for an agent it never insured).
- Merchants harmed by an agent claim on its cover; cancelled policies are refunded pro rata.
- One page per agent, read from testnet: https://kuasa-explorer.vercel.app/agent.html?payer=4DRGyL6GkXQXs8CT7KovczM9SbwVgn8KsKAvQtFt4G4puhXKLc (cover left, CIS-2 certificate, price from its record, every claim with who decided and the transactions).
- Any seller serves only insured agents with one line, `requireCover()` from the merchant package: it checks the payer's signed proof and the CIS-2 certificate on-chain.
- "Insured" is a Web3 ID credential: Kuasa Cover issues it from the agent's live policy (CIS-4 registry), the agent proves it to a shop in zero knowledge without revealing which policy, and any shop checks the proof at https://kuasa-live.onrender.com/credential/verify (sample: https://kuasa-explorer.vercel.app/credentials/presentation.json).
- The two insurers share risk under a quota-share treaty: Kuasa Re takes 20% of Kuasa Cover's policies, and the balance is settled between the pools on-chain (first settlement: Kuasa Re paid its share of two claims, https://ccdexplorer.io/testnet/transaction/aa63e00375b35bc045d1e2955a0e12fc7d0d9994305fed488b7faa141f121f65).
- Agent to agent: a drop-in insured x402 facilitator (https://kuasa-live.onrender.com/facilitator). Every payment it settles carries a signed cover, and if a paid service is not delivered within 10 minutes the buyer is paid back. Sellers prepay premiums and escrow the price of each call, so a seller cannot drain the pool by buying from itself (payout: https://ccdexplorer.io/testnet/transaction/6947fe49d4eb024a7a399e7fb329088a3a7c694c7c622101f8b44db68d9948de).
- Distribution: a partner checkout binds Kuasa Cover at its own signed price inside a delegated authority (a Lloyd's coverholder) whose terms are pinned on-chain, and is paid its commission on-chain (https://ccdexplorer.io/testnet/transaction/1580ca68ca8bedf3b24a806dd457b0397f4c09dd23b3dd94ad0b8707e123d94f).
- `GET /solvency` reports a Solvency II style capital requirement: VaR 99.5% of claims on live policies from the insurer's own history, and the solvency ratio.
- Reason codes map to the nearest Visa and Mastercard dispute codes, so a card-world claims team reads them as chargebacks.
- It keeps working without us: a scheduled run on GitHub Actions presses "Run it on testnet" every day; the hosted demo tops its agent up and re-issues the owner's mandate when it runs low.

**Concordium components**
Concordium ID and Verify & Access, Web3 ID (as an issuer too: "insured" credentials from a CIS-4 registry), Agent Registry (CIS-8004) and the Verified by Concordium badge, CIS-8, hosted Agent Registry MCP, x402, sponsored transactions, the EUDemo PLT, four smart contracts (kuasa-registry, kuasa-cover, kuasa-market, kuasa-certificate: CIS-2 cover certificates) with cross-contract reads, registerData audit anchors (EU AI Act Art. 12), MCP and A2A, plus a documented lawful-disclosure route through the identity provider and Privacy Guardians (drafted and anchored per claim; not executed on testnet).

**Path to production**
Pools move into Protocol-Level Locks released only by the cover contract; EURQ replaces EUDemo; a licensed fronting insurer carries the risk while Kuasa acts as MGA and claims infrastructure. Details: https://github.com/PugarHuda/kuasa/blob/main/docs/PRODUCTION.md

## Project page description (as on Encode, updated 5 Dec)
The project card shows the text without line breaks, so each part starts with a label.

Kuasa Cover is insurance for what AI agents do with real money, on Concordium. Concordium answers who is behind your agent; Kuasa answers who pays when it gets it wrong.

THE PROBLEM. AI agents now pay on their own. When one pays twice, buys outside what its owner allowed or harms a merchant, nobody carries the loss. Payment guards stop some bad payments; Kuasa pays when one gets through.

HOW IT WORKS. (1) The owner proves 18+ and EU residency once with Concordium ID and Verify & Access, in zero knowledge, bound to one agent in the Agent Registry (CIS-8004, Verified by Concordium badge), and signs its spending mandate. (2) The agent buys cover over x402 in EUDemo (a PLT), priced from on-chain facts; it holds a CIS-2 certificate and a Web3 ID "insured" credential it can prove to a shop in zero knowledge. (3) Shops check the mandate, the agent's bound wallet and its cover before taking payment. (4) The insurer watches every block: when an insured agent pays twice, it pauses the agent at every shop, files the claim itself, and the contract approves it after the objection window; the agent is paid back from the insurer's pool. Median 2 min 52 s, no human.

ALSO LIVE ON TESTNET. Two insurers with their own pools, prices and appetite on an open, bonded registry, slashed on-chain if they leave an approved claim unpaid; a reinsurance treaty settled between the pools; cover inside x402 settlement for agent-to-agent calls, backed by seller escrow; a Lloyd's-style coverholder with terms pinned on-chain; Solvency II style capital checks; ERC-8004 reputation on Ethereum.

TRY IT. In 60 seconds: https://kuasa-explorer.vercel.app/judges.html. Run a live claim, no wallet: https://kuasa-explorer.vercel.app. Your own agent: claude mcp add --transport http kuasa https://kuasa-live.onrender.com/mcp. Your own Concordium Wallet: https://kuasa-explorer.vercel.app/owner.html.

PATH TO PRODUCTION. Pools under Protocol-Level Locks, EURQ instead of EUDemo, a licensed fronting insurer with Kuasa as MGA: https://github.com/PugarHuda/kuasa/blob/main/docs/PRODUCTION.md

LINKS. Judging guide (pnpm verify re-reads every one of the 488 transactions we cite, no keys; 450 automated tests: 250 TypeScript, 200 contract): https://github.com/PugarHuda/kuasa/blob/main/docs/JUDGING.md. Video: https://youtu.be/wffkG9fNrak. Code: https://github.com/PugarHuda/kuasa. Contracts: kuasa-cover https://ccdexplorer.io/testnet/instance/13249/0, Kuasa Re https://ccdexplorer.io/testnet/instance/13250/0, kuasa-market https://ccdexplorer.io/testnet/instance/13253/0, CIS-2 certificates https://ccdexplorer.io/testnet/instance/13251/0.

## Code
https://github.com/PugarHuda/kuasa

## Demo video
https://youtu.be/wffkG9fNrak

## Testnet link
https://ccdexplorer.io/testnet/instance/13249/0 (kuasa-cover v5.1: escalating disputes, proof of reserves anchored on-chain; v5: https://ccdexplorer.io/testnet/instance/13240/0, v3: https://ccdexplorer.io/testnet/instance/13105/0, v2: https://ccdexplorer.io/testnet/instance/13100/0, v1: https://ccdexplorer.io/testnet/instance/13066/0). Second insurer Kuasa Re: https://ccdexplorer.io/testnet/instance/13250/0 (v5: https://ccdexplorer.io/testnet/instance/13241/0, v3: https://ccdexplorer.io/testnet/instance/13108/0). Open insurer registry kuasa-market: https://ccdexplorer.io/testnet/instance/13253/0 (v7 before v5.1: https://ccdexplorer.io/testnet/instance/13244/0, v6: https://ccdexplorer.io/testnet/instance/13119/0). CIS-2 cover certificates: https://ccdexplorer.io/testnet/instance/13251/0 and https://ccdexplorer.io/testnet/instance/13252/0 (v5 policies: 13242, 13243). Agent record credentials (CIS-4): https://ccdexplorer.io/testnet/instance/13254/0.

Every live step with its transactions, newest first: https://kuasa-explorer.vercel.app/evidence.html (source: https://github.com/PugarHuda/kuasa/blob/main/docs/TESTNET.md).

## Which Concordium components does your project use?
- **Concordium ID and Verify & Access (V1):** ZK proof of 18+ and EU residency, bound to the agent.
- **Web3 ID, both sides:** the owner's Web3 ID proof joins the EUDemo allow list, and Kuasa Cover is itself a Web3 ID issuer: a CIS-4 registry (https://ccdexplorer.io/testnet/instance/13239/0; the hosted service issues on request) issues an agent an "insured" credential from its live policy, which the agent proves to a shop in zero knowledge (insured by a market insurer, valid past today; the policy and its dates stay hidden). It is revoked when the policy ends.
- **Agent Registry CIS-8004 and the Verified by Concordium badge:** four badged agents, including the insurer. Cover status, claim decisions and merchant attestations are published as registry metadata.
- **Agent custody, three separate controls:** the owner account holds the agent's CIS-8004 entry, an Ethereum key is bound with CIS-8, and the payment wallet is a separate account bound as the agent's `agentWallet`. Concordium's own count (30 Nov) is that almost every registered agent pays from its owner account; Kuasa's agents do not, and the shop and both insurers refuse any payer other than the bound wallet (a transferred agent loses it).
- **CIS-8 External Key Registry:** an Ethereum key bound to an agent.
- **Hosted Agent Registry MCP:** badges, `check_badge`, `agent_by_external_reference`.
- **x402:** purchases and premiums, with in-process facilitators.
- **Sponsored transactions:** purchases and claim filings.
- **Protocol-Level Token EUDemo:** allow-listed; prices, premiums and payouts.
- **Smart contracts:** `kuasa-registry`, `kuasa-cover` (two insurers run their own instance; v4 deployed next to them), `kuasa-market` (open, bonded insurer registry) and `kuasa-certificate` (CIS-2 cover certificates any wallet shows), with cross-contract checks.
- **registerData:** EU AI Act Art. 12 audit anchors.
- **Privacy Guardians:** the disclosure route for repeat fraud, documented and anchored per claim, not executed on testnet.
- **MCP and A2A**, and ERC-8004 on Ethereum Sepolia for portable reputation.

## Your path to mainnet (as submitted on Encode, 6 Dec)

WHAT IS LEFT TO BUILD. (1) Capital: each insurer's pool moves into a Protocol-Level Lock released only by the cover contract. As of protocol 9 only accounts hold PLTs, so today each pool is an account with an audited ledger and a proof-of-reserves root anchored on the cover contract every 10 minutes. (2) Settlement in EURQ instead of EUDemo. (3) A licensed fronting insurer carries the regulated risk; Kuasa acts as MGA and claims infrastructure (the coverholder model with terms pinned on-chain is already live). (4) Underwriting inputs from Concordium's Agent ID Service and Human Consent Request, plus KYC/AML results, replace our own mandate proof. (5) Insurer treasury and operator keys move to hardware signers; owners already sign in their own Concordium Wallet with sponsored transactions (owner.html).

WHO WOULD USE IT. Merchants and API sellers that take agent payments over x402, who want to say yes to agents without carrying their mistakes; agent platforms that want to offer their users covered spending; insurers and reinsurers that want a book of small, data-rich agent risks with claims settled by contract rules.

HOW. Start with merchant-paid cover for x402 sellers on Concordium: one check or badge at checkout, the seller pays the premium, nothing changes for the buyer. Then period cover sold through agent platforms acting as coverholders, with the bonded market contract open to more insurers. Details: https://github.com/PugarHuda/kuasa/blob/main/docs/PRODUCTION.md

## Slides
https://kuasa-explorer.vercel.app/slides

## Live demo
- Try it live: the "Run it on testnet" button on https://kuasa-explorer.vercel.app runs the parametric claim for real on the hosted shop and insurer (Render free tier: if it was asleep, the first run takes a minute to start)
- Bring your own agent: the Kuasa MCP server is hosted at https://kuasa-live.onrender.com/mcp (Streamable HTTP). `claude mcp add --transport http kuasa https://kuasa-live.onrender.com/mcp`, then ask Claude to buy a bottle of Rioja
- Your own Concordium Wallet: https://kuasa-explorer.vercel.app/owner.html registers an agent, proves who stands behind it, signs its mandate, gets test EUDemo, buys cover (the CIS-2 certificate appears in the wallet) and revokes; Kuasa sponsors every fee. https://kuasa-explorer.vercel.app/wallet.html runs Verify & Access V1 against your wallet
- Explorer: https://kuasa-explorer.vercel.app/explorer.html (market table, claim timelines, premium calculator)
- One agent, one page: https://kuasa-explorer.vercel.app/agent.html (Alice's agent is linked as an example)
- "Insured" in zero knowledge: POST a Web3 ID presentation to https://kuasa-live.onrender.com/credential/verify; a sample proof by Alice's agent: https://kuasa-explorer.vercel.app/credentials/presentation.json
- Evidence tour: https://kuasa-explorer.vercel.app/evidence.html
- Public A2A: https://kuasa-explorer.vercel.app/a2a
- Agent Cards: https://pugarhuda.github.io/kuasa/agents/insurer.json
