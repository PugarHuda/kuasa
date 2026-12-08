# Where Kuasa plugs into other projects (proposals)

These use what is already live; none needs a new contract.

## OpenTab (an open tab for agents, signed receipts per call)

OpenTab's buyer agent pays a seller per call on an open tab, with every call receipted and signed. The two losses a tab
leaves are the ones Kuasa already covers:
- **A seller that takes the tab and stops serving.** The settlement oracle (`packages/merchant/src/oracle.ts`) files a
  claim when a payment is final on-chain but the seller's side failed; for a tab, the attestation is "N receipted
  calls paid, M served". With OpenTab's signed receipts as the attestation's evidence, the contract assesses it.
- **A tab that ends in a default.** Seller-paid SD10 cover through the insured facilitator: the seller's escrow pays
  the buyer back, so a seller has a reason to deliver.
Integration: OpenTab's facilitator points at `https://kuasa-live.onrender.com/facilitator`, or runs the oracle module
beside its own.

## Cover for MCP skill providers (Sherlock's model)

Sherlock covers protocols against what their audited code gets wrong; Kuasa can cover an MCP server's paid tools the
same way: the provider buys cover for its tool calls (the coverholder model, terms pinned on-chain), a buyer whose paid
call returned a signed wrong result files WI10 with the provider's signed request and response (`fileWrongItem`
checks the signatures), and the provider's premium reflects its record (`merchant-risk.ts`).

## Agent identity and payments rails

Concordium's Agent ID Service and EURQ are not public yet: the mandate proof and EUDemo stand in for them, and both
swap in without a contract change (docs/PRODUCTION.md).
