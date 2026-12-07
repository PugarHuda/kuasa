# Try Kuasa Cover yourself (10 minutes, no wallet needed)

For anyone outside the team. Pick one; the first needs only a browser.

## 1. Press the button (usually 3 to 10 minutes)

Open [kuasa-explorer.vercel.app](https://kuasa-explorer.vercel.app) and press **Run it on testnet**. Alice's insured agent pays twice for one loaf; watch the insurer spot it, pause the agent, file the claim and get it paid. Every line links to a Concordium testnet transaction. If it says the service is waking up, wait a minute and press again.

## 2. Let your own Claude be the agent (5 minutes)

```
claude mcp add --transport http kuasa https://kuasa-live.onrender.com/mcp
```

(or add `https://kuasa-live.onrender.com/mcp` as a custom connector in Claude). Then ask:

> Buy me a bottle of Rioja from the Kuasa shop.

It is refused for lacking cover, prices it, and asks you first, since cover is a second purchase you did not ask for. Say *"Yes, buy the cover, then the wine"*: it buys cover over x402 and then the bottle. Ask next: *"Show my cover status"*, *"What products do the insurers sell?"*, *"Prove to a members-only seller that I'm insured"*.

## 3. Use your own Concordium Wallet (identity step)

[wallet.html](https://kuasa-explorer.vercel.app/wallet.html) asks your testnet Concordium Wallet for a zero-knowledge proof (18+, EU resident) and anchors the request.

## Tell us how it went

Open an issue at [github.com/PugarHuda/kuasa/issues](https://github.com/PugarHuda/kuasa/issues) (or send it to whoever shared this page) with: which option you tried, one transaction link from your run, and what was confusing. Runs by people outside the team are listed in [TESTNET.md](TESTNET.md).
