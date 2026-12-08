# How the cover contract got here

One idea drove every version: **take decisions away from the insurer.** v1 let Kuasa decide everything; v8.2 leaves it only a veto inside a public window, and even that veto can be countered up to a vote of the capital. Each step was deployed next to the live book, proven on testnet, then made production; older books stay on-chain and are still read (live policies, history, reinsurance).

| Version | Date (2026) | Books (Kuasa Cover / Kuasa Re) | What it took away from the insurer | Proof |
|---|---|---|---|---|
| v1 | 19 Nov | `<13066,0>` | nothing: policies, claims and payouts recorded on-chain, Kuasa decides | first paid claim, [TESTNET.md](TESTNET.md#kuasa-cover-transaction-by-transaction) |
| v2 | 20 Nov | `<13100,0>` | small claims: `autoApprove` under published rules, anyone involved can object | autoApprove + payout |
| v3 | 21 Nov | `<13105,0>` / `<13108,0>` | filing: the insurer files duplicates it detects (`fileClaimFor`); bonded objections; a second insurer and a market | the market, reinsurance settlement |
| v4 | 4 Dec | `<13233,0>` (side-by-side) | unbounded objections: one per account, doubling bonds, reclaim after 14 days | `cover-v4-demo.ts` |
| v5 / v5.1 | 4 Dec | `<13240,0>` / `<13241,0>`, `<13249,0>` / `<13250,0>` | the last word in a dispute: UMA-style escalation, 3 rounds; reserves root anchored on-chain | escalation on testnet |
| v6 | 7–8 Dec | `<13299,0>` / `<13300,0>` | **duplicate claims**: anyone files, the contract reads the two receipts itself, Kuasa can only veto in the window | claim 0 on `<13299,0>`, no human, no Kuasa assessment |
| v7 | 8 Dec | `<13305,0>` / `<13306,0>` | **failed settlements**: an oracle beside the x402 facilitator files them; **disputes past 3 rounds**: a commit-reveal vote of capital providers, weighted by Merkle proofs against the anchored reserves | claim 0 on `<13305,0>` (oracle) |
| v8 | 8 Dec | `<13310,0>` / `<13311,0>` | **wrong items**: the contract checks the shop's two Ed25519 signatures (cart, delivery); k-of-n oracles; the operator may object (hold for a human instead of veto) | — |
| v8.1 | 8 Dec | `<13315,0>` / `<13316,0>` | an operator that objected cannot judge the claim once countered; oracle attestations keyed per terms (no griefing) | claim 2 on `<13315,0>` (wrong item, paid) |
| **v8.2** | 8 Dec | **`<13320,0>` / `<13321,0>`**, market `<13324,0>` | an operator that objected may still *approve* a countered claim (only rejecting is barred), so a held claim can always end | claim 0 on `<13320,0>`: 3 rounds, vote 77.09 to 11.33, 11.5 EUDemo paid |

**Why five versions on 8 December.** Each was a production run that found something: v6 and v7 showed the operator's objection always failed, so a "hold for a human" became a veto (fixed in v8); a security review found an operator that objected could still judge a countered claim (v8.1); v8.1 then left a countered claim with no way to end (v8.2, the claim paid ex gratia). Every bug, fix and transaction is in [TESTNET.md](TESTNET.md#two-bugs-the-production-runs-found-8-dec-2026). The contracts are now frozen for judging.

Design notes per version: [V6.md](V6.md), [V7.md](V7.md), [V8.md](V8.md). Who decides each kind of claim today: [trust.html](https://kuasa-explorer.vercel.app/trust.html).
