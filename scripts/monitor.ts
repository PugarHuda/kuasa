/**
 * Alerts for the hosted insurers: exits non-zero (so the scheduled workflow fails and GitHub notifies the
 * maintainers) when an insurer is insolvent, below its SCR, or its on-chain proof-of-reserves anchor has
 * fallen behind its served root for more than 30 minutes, or the insured facilitator or coverholder book does not answer, and pushes the alerts to KUASA_ALERT_NTFY (an ntfy.sh
 * topic) when set. Read-only, no keys.
 *   tsx monitor.ts [origin=https://kuasa-live.onrender.com]
 */
const ORIGIN = (process.argv[2] ?? 'https://kuasa-live.onrender.com').replace(/\/$/, '');
const get = async (path: string) => {
  const r = await fetch(ORIGIN + path, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};

/** The alerts for one insurer's /solvency and /reserves answers (empty when healthy). */
function alerts(name: string, s: { solvent?: boolean; capitalRequirement?: { solvencyRatio?: number } }, r: { root?: { hash: string }; anchored?: { root: string; at: number } | null }, now = Date.now()) {
  const out: string[] = [];
  if (!s.solvent) out.push(`${name}: insolvent (pool below live exposure)`);
  const ratio = s.capitalRequirement?.solvencyRatio;
  if (ratio !== undefined && ratio < 1) out.push(`${name}: solvency ratio ${ratio} below 1 (capital under the SCR)`);
  // the server anchors a changed root within 10 minutes; 30 leaves room for a slow block
  if (r.root && r.anchored !== undefined && (!r.anchored || r.anchored.root !== r.root.hash) && now - (r.anchored?.at ?? 0) > 30 * 60_000) out.push(`${name}: proof-of-reserves root ${r.root.hash.slice(0, 12)}… not anchored on-chain`);
  return out;
}

const found: string[] = [];
for (const [name, q] of [['Kuasa Cover', ''], ['Kuasa Re', '?insurer=re']]) {
  // one retry after 90 s: a deploy or a free-tier cold start answers 502 for a minute or two
  const check = async () => found.push(...alerts(name, await get(`/solvency${q}`), await get(`/reserves${q}`)));
  try { await check(); }
  catch { await new Promise((r) => setTimeout(r, 90_000)); try { await check(); } catch (e) { found.push(`${name}: unreachable (${(e as Error).message})`); } }
}
// the insured x402 facilitator and the coverholder book answer too (same one retry)
for (const path of ['/facilitator/ledger', '/coverholders']) {
  try { await get(path); }
  catch { await new Promise((r) => setTimeout(r, 30_000)); try { await get(path); } catch (e) { found.push(`${path} unreachable (${(e as Error).message})`); } }
}
// the accounts that pay the fees: a testnet transaction costs 30 to 45 CCD, and a node refuses one whose energy
// deposit exceeds the balance (8 Dec: decisions failed with the treasury at 299 CCD)
{
  const { AccountAddress } = await import('@concordium/web-sdk');
  const { connect } = await import('@kuasa/chain');
  const grpc = connect();
  const payers = { 'Kuasa Cover treasury': '3z1Xbe1xvT256jjptnBBPNQzESMM3xv8CYV45gEDu4PnkLmBut', 'Kuasa Cover operator': '4Tw9uzZZSQmbLytV8XqRYU5dCDyrhu8yWU2xwvXovaS54sTZzJ', 'Kuasa Re treasury': '3QLQkD8ZK4NDKEgQmxrwXkESkw3wwztrtF1sjjbYkGpHEsFcLo', 'shop sponsor': '4HeXqTdciL1dVAaNZ6kiVRAH3syJcDnFtqLM3z3phWbAq32UNp' };
  for (const [name, a] of Object.entries(payers)) {
    const ccd = await grpc.getAccountInfo(AccountAddress.fromBase58(a)).then((i) => Number(i.accountAmount.microCcdAmount) / 1e6).catch(() => null);
    if (ccd !== null && ccd < 1000) found.push(`${name} ${a.slice(0, 8)}… holds ${ccd.toFixed(0)} CCD: under 1000, its transactions will start failing`);
  }
}
for (const a of found) console.error(`ALERT ${a}`);
// and a push to the maintainers' ntfy topic, when one is set (KUASA_ALERT_NTFY, e.g. a GitHub secret)
if (found.length && process.env.KUASA_ALERT_NTFY) await fetch(`https://ntfy.sh/${encodeURIComponent(process.env.KUASA_ALERT_NTFY)}`, { method: 'POST', headers: { title: 'Kuasa Cover alert', priority: 'high' }, body: found.join(String.fromCharCode(10)) }).catch((e) => console.error('ntfy:', (e as Error).message));
if (!found.length) console.log('ok: both insurers solvent, above their SCR, reserves anchored; facilitator and coverholder book answering');
process.exit(found.length ? 1 : 0);
