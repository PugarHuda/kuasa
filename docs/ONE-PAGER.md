# Kuasa Cover: insurance for AI agents that buy things

**The problem.** An AI agent with a wallet will make mistakes: it pays twice, buys outside what its owner meant, or receives the wrong item. Today nobody pays for those mistakes, so owners do not let agents spend.

**What Kuasa does.** An agent's owner signs a mandate (what the agent may buy, how much, from whom) and proves who they are in zero knowledge (18+, EU resident; Concordium Verify & Access). An insurer prices cover from that mandate and the agent's record, and the agent buys it over x402. Then the insurer watches every finalized block. When an insured agent pays twice, the insurer pauses the agent at every shop, files the claim itself, and the contract approves and pays it once the objection window passes. No human is involved, and the owner never has to notice the mistake.

**Try it (one click, real testnet):** https://kuasa-explorer.vercel.app, then "Run it on testnet". From the mistake to the payout takes **2 min 54 s** (median of the hosted runs on the live contract, block times on-chain). Every step is a Concordium testnet transaction.

## Live on Concordium testnet

| | |
|---|---|
| Insurers | Two, each with its own pool: Kuasa Cover `<13249,0>` and Kuasa Re `<13250,0>` (kuasa-cover v5.1) |
| Open market | `<13253,0>`: an insurer joins with a 100 CCD bond, and anyone can slash one that approves a claim and leaves it unpaid |
| Proof of cover | CIS-2 certificates `<13251,0>`/`<13252,0>`; zero-knowledge "insured" and "clean record" Web3 ID credentials `<13239,0>`/`<13254,0>` |
| Disputes | Escalating bonds (UMA-style, the bond doubles each round, 3 rounds), then a stake-weighted juror panel (Kleros-style) |
| Capital | SCR from a one-year VaR 99.5%, tranche shares on CIS-2, Merkle-sum proof of reserves anchored on-chain, quota-share reinsurance between the two insurers settled on-chain, withdrawal queue under the SCR |
| Agent-to-agent | An insured x402 facilitator (`/facilitator`): each settled payment carries a signed cover. If the seller does not confirm delivery of a paid service within 10 minutes, the buyer is paid back (SD10). Sellers prepay premiums and escrow each call's price, so no seller can drain the pool |
| Distribution | Coverholders under a delegated authority pinned on-chain: a partner checkout binds cover at its own signed price and is paid its commission on-chain. Products (duplicates only, merchant protection, standard) at `/products` |
| Evidence | **[docs/TESTNET.md](TESTNET.md)**: 250+ transactions, every one re-checked by `pnpm verify` |

## Why it matters on Concordium

Concordium has identity at the protocol level. That makes it possible to insure an agent whose owner is a verified adult in the EU without learning who that owner is. Concordium's roadmap (Agent IDP, Verify & Pay, Protocol-Level Locks) slots into the seams already built: see [PRODUCTION.md](PRODUCTION.md).

## Unique

1. The insurer files the claim itself, from receipts on the chain. The victim does not have to notice.
2. A circuit breaker across shops stops the agent before any more money leaves.
3. Credentials come from the insurer's books, not from the agent's word: a seller learns only that the agent is insured, or that its record is clean.
4. Insurers compete in an open, bonded market, and they reinsure each other on-chain.

**Code:** a TypeScript monorepo plus Rust contracts, with 200+ TypeScript tests plus the contracts' own suites (34 for kuasa-cover). Integration guide: [INTEGRATIONS.md](INTEGRATIONS.md). Video: see [SUBMISSION.md](SUBMISSION.md).
