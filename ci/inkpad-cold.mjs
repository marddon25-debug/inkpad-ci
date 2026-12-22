// INK Launcher, CI only: what a visitor gets on a token page from a server that has JUST started (nothing in memory),
// for a token whose trades already landed. Run once per server mode; the workflow restarts the server before each run.
//   node inkpad-cold.mjs <label> <token>
// It times the page's own three reads (trades, candles, market) straight from the API, then loads the page in a
// browser and times the figures, the trade list and the chart. No wallet, no transaction.
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(`${process.cwd()}/package.json`);
const { chromium } = require("playwright");
const [label, token] = process.argv.slice(2);
const APP = process.env.APP_URL || "http://127.0.0.1:3112";
const BASE = `${APP}/launchpad`;
const SHOTS = process.env.SHOTS || "/tmp/shots";
const LOG = `${process.env.RUNNER_TEMP || "/tmp"}/e2e.log`;
let failures = 0;
const log = (...a) => { const l = a.join(" "); console.log(l); fs.appendFileSync(LOG, l + "\n"); };
const check = (ok, what) => { log(`${ok ? "PASS" : "FAIL"} [${label}] ${what}`); if (!ok) failures++; };
const speed = (what, ms) => log(`SPEED [${label}] ${what}: ${ms === null ? "-" : Math.round(ms) + " ms"}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (s) => { const m = /\$\s*([\d.,]+)\s*([KMB]?)/.exec(String(s)); return m ? Number(m[1].replace(/,/g, "")) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]] || 1) : null; };
const q = "chain=ink-mainnet";

// one API read, repeated until it carries data: when the first answer came, and when the first answer WITH data came
async function api(name, path, has, ms = 120_000) {
  const t0 = Date.now();
  let first = null, n = 0, last = null;
  while (Date.now() - t0 < ms) {
    const t = Date.now();
    try {
      const r = await fetch(`${BASE}${path}`, { headers: { accept: "application/json" } });
      last = await r.json().catch(() => null);
      n++;
      if (first === null) first = Date.now() - t;
      if (r.ok && last && has(last)) { speed(`${name}: first answer`, first); speed(`${name}: answer with data (after ${n} request${n > 1 ? "s" : ""})`, Date.now() - t0); return last; }
    } catch { /* the server may still be starting */ }
    await sleep(1500);
  }
  speed(`${name}: first answer`, first);
  check(false, `${name}: no data within ${ms / 1000} s (last answer: ${JSON.stringify(last)?.slice(0, 160)})`);
  return null;
}

async function main() {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token || "")) { check(false, "no token address given (the launch did not produce one)"); process.exit(1); }
  const trades = await api("trades API", `/api/token/${token}/trades?${q}&limit=2000`, (d) => Array.isArray(d.trades) && d.trades.length >= 4);
  // a restarted server starts from the stretches of the chain it kept: it reads the newest blocks, not all of them again
  // (INK_LOG_READS: the log node's count when this server started; the whole history of the live pad is over 70 reads)
  if (process.env.INK_LOG_READS) {
    const n = Number((await (await fetch("http://127.0.0.1:8642/__logrpc")).text()).split(" ")[0]) - Number(process.env.INK_LOG_READS);
    check(n > 0 && n <= 30, `a server that has just started listed the trades after ${n} log reads (limit 30)`);
  }
  // Every landed trade, once: the browser test made EXPECT trades on this token (the first is the opening buy inside the launch transaction). The list is given up to 90 s to settle, then printed.
  const EXPECT = Number(process.env.INK_EXPECT_TRADES || 0);
  let list = trades?.trades ?? [], settled = 0;
  const tS = Date.now();
  while (EXPECT && list.length < EXPECT && Date.now() - tS < 90_000) {
    await sleep(3000);
    try { const d = await (await fetch(`${BASE}/api/token/${token}/trades?${q}&limit=2000`)).json(); if (Array.isArray(d.trades)) list = d.trades; } catch {}
  }
  settled = Date.now() - tS;
  if (trades) log(`NOTE [${label}] trades API: ${trades.trades.length} at the first answer, ${list.length} after ${Math.round(settled / 1000)} s`);
  const key = (t) => `${String(t.txHash).toLowerCase()}|${t.side}|${Number(t.tokenAmount).toPrecision(9)}`;
  for (const t of [...list].sort((a, b) => a.time - b.time)) log(`TRADE [${label}] ${String(t.txHash).slice(0, 12)} ${t.side} ${t.venue ?? "-"} base ${Number(t.baseAmount).toPrecision(6)} token ${Number(t.tokenAmount).toPrecision(9)} trader ${String(t.trader).slice(0, 8)} t ${t.time}`);
  const volume = list.reduce((n, t) => n + Number(t.baseAmount || 0), 0);
  log(`NOTE [${label}] sum of listed trades: ${volume.toPrecision(8)} base`);
  fs.writeFileSync(`${process.env.RUNNER_TEMP || "/tmp"}/ink-trades-${label}.json`, JSON.stringify({ keys: list.map(key).sort(), volume }));
  if (EXPECT) check(list.length === EXPECT && new Set(list.map(key)).size === EXPECT, `trades API lists every landed trade once (${list.length} listed, ${new Set(list.map(key)).size} distinct, ${EXPECT} made)`);
  else if (trades) check(true, `trades API lists ${trades.trades.length} landed trades (total ${trades.total ?? "-"}, syncing ${!!trades.syncing})`);
  const candles = await api("candles API", `/api/token/${token}/candles?${q}&tf=60&limit=1500`, (d) => Array.isArray(d.candles) && d.candles.length >= 1);
  if (candles) check(true, `candles API has ${candles.candles.length} candle(s)`);
  const marketRaw = await api("market API", `/api/token/${token}/market?${q}`, (d) => { const m = d.market ?? d; return Number(m.volume24hBase) > 0 || Number(m.volume24hUsd) > 0; });
  const market = marketRaw ? (marketRaw.market ?? marketRaw) : null;
  if (market) check(true, `market API: 24h volume ${market.volume24hBase} (base), liquidity ${market.liquidityBase} (base), holders ${market.holders}`);
  // a pool launch: the liquidity read is the pool's own and is a real number
  if (market) check(Number(market.liquidityBase) > 0, `market API: the pool's liquidity is read (${market.liquidityBase} base)`);

  const liqShown = (v) => (money(v) ?? 0) > 0 || (/^[\d.,]+\s+ETH$/.test(String(v ?? "")) && Number(String(v).replace(/[^\d.]/g, "")) > 0);
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const t0 = Date.now();
  await page.goto(`${BASE}/ink/token/${token}`, { waitUntil: "commit" });
  const root = page.locator(`[data-ink-token="${token}"]`);
  await root.waitFor({ timeout: 60_000 }).then(() => speed("page: token figures shown", Date.now() - t0), () => check(false, "page: token figures did not show in 60 s"));
  await root.locator("canvas").first().waitFor({ timeout: 60_000 }).then(() => speed("page: chart canvas drawn", Date.now() - t0), () => check(false, "page: no chart in 60 s"));
  const rows = page.locator('[aria-labelledby="ink-tape"] tbody tr');
  let listed = 0;
  for (const end = Date.now() + 120_000; Date.now() < end; await sleep(500)) { listed = await rows.count(); if (listed >= 4) break; }
  if (listed >= 4) speed(`page: trade list filled (${listed} rows)`, Date.now() - t0);
  check(listed >= 4, `page: trade list shows landed trades (${listed} rows)`);
  let fig = {};
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(1000)) {
    const t = (await page.locator("main").innerText()).replace(/\n+/g, " ");
    fig = { liq: (/Liquidity\s+(\S+(?:\s+ETH\b)?)/.exec(t) || [])[1], vol: (/Volume 24h\s+(\S+)/.exec(t) || [])[1], trades: (/Trades\s+(\S+)/.exec(t) || [])[1], holders: (/Holders\s+(\S+)/.exec(t) || [])[1] };
    if (fig.vol && fig.vol !== "-" && liqShown(fig.liq)) break;
  }
  speed("page: liquidity and 24h volume shown", Date.now() - t0);
  check(fig.vol && fig.vol !== "-", `page: 24h volume shown (${fig.vol ?? "not found"})`);
  // (in dollars, or, when the ETH price could not be read, in ETH with its unit: never a bare number)
  check(liqShown(fig.liq), `page: the pool's liquidity is shown (${fig.liq ?? "not found"})`);
  log(`NOTE [${label}] page figures: liquidity ${fig.liq}, volume 24h ${fig.vol}, trades ${fig.trades}, holders ${fig.holders} (holders come from the explorer, which has no fork tokens)`);
  await page.screenshot({ path: `${SHOTS}/cold-${label}-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await sleep(300);
  await page.screenshot({ path: `${SHOTS}/cold-${label}-mobile.png`, fullPage: true });
  await browser.close();
  log(failures ? `COLD ${label} FAILED: ${failures} check(s)` : `COLD ${label} PASSED`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { log(`COLD ${label} ERROR ${e.stack || e}`); process.exit(1); });
