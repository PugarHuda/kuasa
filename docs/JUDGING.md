# Judging Kuasa Cover in five minutes

**Payment guards stop a bad payment before it happens. Kuasa pays when one gets through.** Kuasa
Cover is insurance for what an AI agent gets wrong with real money, on Concordium.

Short on time? [The 60-second page](https://kuasa-explorer.vercel.app/judges.html): one claim in four transactions and live numbers. What we have not solved yet: [README, known limits](../README.md#known-limits).

## The four questions a shop asks, and the fifth
Concordium's [Four Questions a Shop Asks Before Selling to an AI Agent](https://www.concordium.com/article/four-questions-a-shop-asks-before-selling-to-an-ai-agent)
(25 Nov 2026) lists what a shop checks before it sells to an agent. Kuasa's shop checks all four before taking payment:

| The shop asks | Kuasa on testnet |
|---|---|
| Is someone accountable behind it? | CIS-8004 entry with a valid Verified by Concordium badge, and the paying account must be the agent's bound `agentWallet` |
| Is the owner old enough? | The owner's Verify & Access V1 proof (18+, EU residency), bound to that one agent and anchored with its audit record |
| Can it pay? | x402 in EUDemo (a PLT), the fee sponsored by the shop's facilitator: the agent holds no CCD |
| How much may it spend? | The owner's signed mandate on `kuasa-registry`: per-order and total budget, merchants, expiry, enforced before payment |

**The fifth question: if the agent gets it wrong anyway, who pays?** Kuasa Cover. The shop sees the agent's cover
(CIS-2 certificate, one `balanceOf` call), and the loss is paid from on-chain evidence, by a bonded insurer.

## 1. Watch (3 minutes)
https://youtu.be/wffkG9fNrak

And one minute with a real Concordium Wallet (the identity step, Verify & Access V1): https://youtu.be/0PuI22XYhdA

## 2. Run it yourself (no wallet, no keys)
- Open https://kuasa-explorer.vercel.app and press **Run it on testnet**. The
  hosted shop and both insurers make Alice's insured agent pay twice for a loaf; the insurer finds the
  pair on-chain, pauses the agent at every shop, files the claim itself, and the contract approves the
  payout after the objection window. Usually 3 to 10 minutes (longer when testnet is slow); every line links to a testnet transaction.
- Or own an agent with your own wallet: https://kuasa-explorer.vercel.app/owner.html registers an agent, proves who
  stands behind it, signs a mandate, gets test EUDemo, pays a premium and receives a CIS-2 cover certificate in the
  wallet, then revokes the mandate, every step signed in the Concordium Wallet (Kuasa sponsors the fees).
  The identity step alone: https://kuasa-explorer.vercel.app/wallet.html runs the identity step (ZK 18+ and EU
  residency, Verify & Access V1) with your Concordium Wallet on testnet; Kuasa anchors the request and the audit record.
- Or bring your own agent: `claude mcp add --transport http kuasa https://kuasa-live.onrender.com/mcp`,
  then ask Claude to buy a bottle of Rioja. It drives Bob's insured agent against the same services.

## 3. Check every claim we make, without trusting us
```bash
git clone https://github.com/PugarHuda/kuasa && cd kuasa && pnpm install
pnpm verify            # every transaction linked from docs/TESTNET.md: finalized, not rejected
pnpm verify --costs    # and the fee each kind of action actually cost (docs/COSTS.md)
```
No keys, no accounts and none of our services: it only reads the public testnet node.

The hosted service, from any terminal:
```bash
H=https://kuasa-live.onrender.com
curl -s $H/solvency | jq '.capitalRequirement, .stressTest'   # VaR 99.5% SCR with a common shock, stress scenarios
curl -s $H/reserves                                           # Merkle sum root over every capital provider's balance
curl -s "$H/price?amount=24"                                  # what a merchant pays to insure a 24 EUR agent order
curl -s $H/reinsurance | jq '.premium, .earned, .due'         # the quota-share treaty, settled on-chain
curl -si $H/members | grep -i challenge                       # a seller asks for a zero-knowledge "insured" proof
curl -s $H/facilitator/ledger | jq '.collected[-2:], .claims[-2:]'   # agent-to-agent cover: premiums in, SD10 payouts out
curl -s $H/coverholders | jq '.terms, .coverholders[0].book'  # delegated authority: terms pinned on-chain, commission paid
curl -s $H/products | jq '.products[].id, .terms.match'      # products, and whether they match the on-chain pin
curl -s $H/risk/4DRGyL6GkXQXs8CT7KovczM9SbwVgn8KsKAvQtFt4G4puhXKLc  # an agent's risk inputs, read from the chain
# re-verify the published zero-knowledge presentation against the CIS-4 registry and its own challenge
P=$(curl -s https://kuasa-explorer.vercel.app/credentials/presentation.json)
curl -s -X POST $H/credential/verify -H 'content-type: application/json'   -d "$(echo "$P" | jq '{presentation, challenge}')"
```
Contract tests:
`cargo test` in `contracts/kuasa-cover`, `contracts/kuasa-market`, `contracts/kuasa-registry`, `contracts/kuasa-registry-v2`, `contracts/kuasa-certificate`, `contracts/kuasa-credentials`, `contracts/kuasa-cover-v6`, `contracts/kuasa-cover-v7` and `contracts/kuasa-cover-v8`, the live book (200 contract tests; `pnpm test` runs the 250 TypeScript tests). v6, claims anyone can file and the contract approves itself, is explained in [V6.md](V6.md); v7, oracle-filed claims and the capital providers' vote, in [V7.md](V7.md); v8, wrong items the contract checks, in [V8.md](V8.md). `pnpm verify` re-reads all 487 transactions TESTNET.md and V7.md link to. [Who decides each kind of claim](https://kuasa-explorer.vercel.app/trust.html).

## 4. What to look at, by judging criterion
| Criterion | Where |
|---|---|
| Depth of integration | Concordium ID and Verify & Access V1 with all three anchors (request, presentation, audit anchor; ZK 18+ and EU residency bound to one agent; also answered by a real Concordium Browser Wallet, [record](https://kuasa-explorer.vercel.app/wallet-proof.json)), Agent Registry CIS-8004 with the badge and the agentWallet each payment must come from (cleared on transfer), Agent Cards from the registry's own builder (badge valid, card hash matches on-chain), CIS-8, hosted Agent Registry MCP, x402, sponsored transactions, the EUDemo PLT, three contracts with cross-contract reads, registerData audit anchors. Table: [README](../README.md#concordium-components) |
| It works | The Try it button above (also run every day by a GitHub workflow that fails if it does not reach the payout); live numbers at https://kuasa-live.onrender.com/stats; [evidence tour](https://kuasa-explorer.vercel.app/evidence.html) (every live step with its transactions); `pnpm verify` |
| Path to production | [PRODUCTION.md](PRODUCTION.md): pools under Protocol-Level Locks, EURQ, a licensed fronting insurer with Kuasa as MGA, independent operators, open security findings |
| Usefulness | Composes with the payment guards other teams built: the insurer prices vet402's delivery verdicts on the merchants an agent may pay (guards stop a bad payment; Kuasa pays when one gets through). Agents now spend money on their own; when one double-pays, buys outside its owner's intent or harms a merchant, Kuasa pays, priced from on-chain facts. From the mistake to the payout: 2 min 52 s, no human (median of the hosted runs on the live contract, block times on-chain) |

## Where Kuasa sits
Card networks are building agent payments (Visa Intelligent Commerce, Mastercard Agent Pay) and Google's AP2 gives
an agent a signed intent from its user. Both answer whether an agent may pay. Neither answers who carries the loss
when a permitted agent still gets it wrong; on cards that is the chargeback, and agent payments on-chain have none.
Kuasa is that liability layer: it reads the AP2 intent, prices the agent from on-chain facts, and pays from
evidence. Any merchant can check cover itself with one standard CIS-2 call on the certificate contract
(`examples/merchant-certificate-check.ts`, or the public A2A skill `certificate`).

## What the contracts enforce, and what waits for Protocol-Level Locks
Enforced on-chain today: the policy terms and limits, the claim lifecycle and its automatic-approval rules
(`autoApprove` refuses anything outside them), bonded objections, and the insurers' CCD bonds on kuasa-market:
an insurer that approves a claim and does not pay is slashed by anyone, into an escrow the juror panel can
veto. Not enforced yet: the EUDemo payout itself, because Protocol-Level Tokens cannot be held by smart
contracts. Concordium's Protocol-Level Locks (Simple, January 2027; contract-authenticated Enhanced, March
2027) are the protocol answer; the cover contract's `claimsAuthorized` view is already the release condition
they need ([PRODUCTION.md](PRODUCTION.md)).

## Honest limits
- The four demo principals prove their identity with keys in scripts (so the flow runs unattended). A fifth owner
  did everything from the official Concordium Wallet: agent #1416, its proof, mandate, premium, policy 8 with its
  CIS-2 certificate in the wallet, and the revocation (TESTNET.md).
- Every role on testnet is played by one team: both insurers, the three jurors, the capital providers
  and the shop ([who runs what](TESTNET.md#who-runs-what)).
- The testnet claims are staged to show each flow, so the loss ratio says nothing about real risk (the base rate does read that book, `GET /book`, but holds its factor at ×1.25 for this reason);
  pricing is checked by simulation in [PRICING.md](PRICING.md).
- A payout is the insurer's own transfer recorded on the contract; until pools sit in Protocol-Level
  Locks the contract cannot check the money moved ([PRODUCTION.md §8](PRODUCTION.md)).
