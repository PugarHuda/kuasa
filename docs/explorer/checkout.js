/*
 * Kuasa Cover checkout widget: "this order is protected", like package protection at a web shop checkout,
 * except the buyer is an AI agent and the merchant pays the premium (merchant-paid cover).
 *
 *   <div data-kuasa-checkout data-amount="24"></div>
 *   <script src="https://kuasa-explorer.vercel.app/checkout.js" defer></script>
 *
 * Shows the premium for the order (GET /price on the hosted insurer: a signed quote, binding for 15 minutes) and what the cover pays for.
 * The merchant's server buys the cover itself (sponsor quote, see docs/INTEGRATIONS.md); the widget only tells
 * the buyer, and its agent, that it is there. No cookies, no tracking, one request per widget.
 */
(() => {
  const API = document.currentScript?.dataset.api || 'https://kuasa-live.onrender.com';
  const css = 'font:14px/1.4 system-ui,sans-serif;border:1px solid #c9c2b0;border-radius:8px;padding:12px 14px;background:#fbf8f1;color:#1d1a14;max-width:420px';
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  for (const el of document.querySelectorAll('[data-kuasa-checkout]')) {
    const amount = Number(el.dataset.amount);
    el.setAttribute('role', 'note');
    el.style.cssText = css;
    el.textContent = 'Kuasa Cover: checking order protection…';
    if (!(amount > 0)) { el.textContent = 'Kuasa Cover: set data-amount to the order total in EUR'; continue; }
    fetch(`${API}/price?amount=${encodeURIComponent(amount)}`)
      .then((r) => r.json())
      .then((p) => {
        if (p.error || p.refused) throw new Error(p.error || p.refused);
        el.innerHTML = `<strong>Order protected by Kuasa Cover</strong><br>
          If an AI agent buys this by mistake (paid twice, outside its owner's intent, wrong item shipped), the
          insurer pays it back on Concordium. Premium ${esc(p.premium.toFixed(2))} ${esc(p.asset)}, <em>paid by the merchant</em>${p.binding ? `, held until ${esc(new Date(p.binding.terms.expires).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))} (signed quote)` : ''}.
          <br><a href="https://kuasa-explorer.vercel.app/explorer.html" style="color:#7a4b00">Claims and payouts, on-chain</a>`;
      })
      .catch(() => { el.textContent = 'Kuasa Cover: protection details unavailable right now'; });
  }
})();
