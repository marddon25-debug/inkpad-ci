// Opt-in (network, not in npm test). How long a NEW trade (made while the page is open) takes to reach the page's trade list and its
// chart, measured from the trade's own block time. Pages run side by side for DURATION seconds.
//   BASE=https://pad.club/launchpad SN_BASE=https://starkpad.fun/launchpad LABEL=prod node scripts/trade-latency-browser.mjs
//   Env: DURATION (s, default 300), ONLY=bnb,arc, CHROME (Chrome for Testing binary), OUT (results dir)
// list  = the trade's row (data-tx, or its explorer tx link) is on the page;
// chart = AFTER: the chart's own trade copy holds it inside its candle (PriceChart __chart);
//         BEFORE (production has no handle): the indexer candles the chart draws (GeckoTerminal OHLCV
//         answers the page received) first cover the trade's minute, or for Starknet the page's
//         own merge of its trades (= the list time).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.env.BASE, SN_BASE = process.env.SN_BASE || BASE, LABEL = process.env.LABEL || "run";
const DURATION = Number(process.env.DURATION || 300);
const HERE = process.env.OUT || path.join(os.tmpdir(), "trade-latency-browser");
fs.mkdirSync(HERE, { recursive: true });
const CHROME = process.env.CHROME || `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const PORT = 9600 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEEP = encodeURIComponent("0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP");
const PAGES = [
  ["starknet (STRK)", `${SN_BASE}/terminal/0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d?chain=starknet`, true],
  ["arc (MALA)", `${BASE}/terminal/0x4f7dc89dc44ad08c20d9680d2ee9cfad69bfda55?chain=arc-mainnet`],
  ["bnb (DNA)", `${BASE}/terminal/0xa991f61940095aea0724ef54077223b048c5cf7b?chain=bsc-mainnet`],
  ["sui mainnet (DEEP)", `${BASE}/terminal/${DEEP}?chain=sui-mainnet`],
].filter((p) => !process.env.ONLY || process.env.ONLY.split(",").some((o) => p[0].startsWith(o)));

const prof = path.join(HERE, `lat-profile-${LABEL}`);
fs.rmSync(prof, { recursive: true, force: true });
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${prof}`, "--window-size=1440,1100", "--host-resolver-rules=MAP chart.test 127.0.0.1", "--no-first-run"], { stdio: "ignore" });
let ok = null;
for (let i = 0; i < 60 && !ok; i++) { await sleep(250); ok = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()).catch(() => null); }

// Each page in its OWN window: tabs behind another tab are hidden (document.hidden), and the pages
// rightly stop polling while hidden, which measured nothing but the pause.
const bws = new WebSocket(ok.webSocketDebuggerUrl);
await new Promise((r) => { bws.onopen = r; });
let bid = 0;
const bsend = (method, params = {}) => new Promise((r) => { const i = ++bid; const h = (e) => { const m = JSON.parse(e.data); if (m.id === i) { bws.removeEventListener("message", h); r(m.result); } }; bws.addEventListener("message", h); bws.send(JSON.stringify({ id: i, method, params })); });
async function openTab() {
  const { targetId } = await bsend("Target.createTarget", { url: "about:blank", newWindow: true });
  let t = null;
  for (let i = 0; i < 20 && !t; i++) { t = (await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json())).find((x) => x.id === targetId); if (!t) await sleep(200); }
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const wait = new Map(), handlers = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && wait.has(m.id)) { const w = wait.get(m.id); wait.delete(m.id); m.error ? w.j(new Error(m.error.message)) : w.r(m.result); }
    else if (m.method) for (const h of handlers) h(m);
  };
  const send = (method, params = {}) => new Promise((r, j) => { const i = ++id; wait.set(i, { r, j }); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true }); return r.result?.value; };
  return { send, ev, on: (h) => handlers.push(h), close: () => ws.close() };
}

const PROBE = `(() => {
  const tx = new Set();
  for (const r of document.querySelectorAll("[data-tx]")) tx.add((r.getAttribute("data-tx") || "").toLowerCase());
  for (const a of document.querySelectorAll("a[href*='/tx/']")) { const m = a.href.match(/\\/tx\\/([^/?#]+)/); if (m) tx.add(decodeURIComponent(m[1]).toLowerCase()); }
  const h = document.querySelector("[data-price-chart]");
  const c = h && h.__chart;
  let onChart = null;
  if (c) {
    const byT = new Map(c.bars.map((b) => [b.time, b]));
    const iv = c.interval > 0 ? c.interval : 1;
    onChart = c.trades.filter((t) => { const b = byT.get(Math.floor(t.time / iv) * iv); return b && t.price >= b.low * 0.999999 && t.price <= b.high * 1.000001; }).map((t) => (t.txHash || "").toLowerCase());
  }
  return { tx: [...tx], onChart };
})()`;

async function watch([label, url, sn]) {
  const tab = await openTab();
  const start = Date.now();
  const trades = new Map(); // tx -> { time (block, s), list, chart }
  const lags = [];
  let lastLag = 0;
  const gtCover = []; // [receivedAt, newest candle start] of each GT OHLCV answer
  const reqs = new Map();
  tab.on(async (m) => {
    if (m.method === "Network.responseReceived") {
      const u = m.params.response.url;
      if (/\/api\/terminal\/|\/api\/token\/.*\/trades|geckoterminal\.com\/.*\/(trades|ohlcv)|jup\.ag/.test(u)) reqs.set(m.params.requestId, u);
    } else if (m.method === "Network.loadingFinished" && reqs.has(m.params.requestId)) {
      const u = reqs.get(m.params.requestId);
      reqs.delete(m.params.requestId);
      const at = Date.now();
      try {
        const b = await tab.send("Network.getResponseBody", { requestId: m.params.requestId });
        const j = JSON.parse(b.base64Encoded ? Buffer.from(b.body, "base64").toString() : b.body);
        if (/ohlcv/.test(u)) {
          const l = j?.data?.attributes?.ohlcv_list;
          if (Array.isArray(l) && l.length) gtCover.push([at, Math.max(...l.map((r) => r[0])), u.includes("minute?aggregate=1&") ? 60 : u.includes("aggregate=5&") ? 300 : u.includes("aggregate=15&") ? 900 : 3600]);
          return;
        }
        const list = Array.isArray(j?.trades) ? j.trades.map((t) => ({ tx: String(t.txHash || "").toLowerCase(), time: t.time })) : Array.isArray(j?.data) ? j.data.map((x) => ({ tx: String(x.attributes?.tx_hash || "").toLowerCase(), time: Math.floor(Date.parse(x.attributes?.block_timestamp) / 1000) })) : [];
        if (process.env.DEBUG) console.error("resp", u.slice(0, 90), list.length, list.length ? Math.round(Date.now() / 1000 - Math.max(...list.map((x) => x.time))) : "-");
        for (const t of list) {
          if (!t.tx || !(t.time > 0)) continue;
          // every trade the page receives; those in its first answers (the history it opened with)
          // are left out at the end: only trades that ARRIVED while watching are timed
          if (!trades.has(t.tx)) trades.set(t.tx, { time: t.time, net: at, list: 0, chart: 0, initial: !settled });
        }
      } catch (e) { if (process.env.DEBUG) console.error("body", u.slice(0, 80), e.message); }
    }
  });
  await tab.send("Network.enable", { maxResourceBufferSize: 50_000_000, maxTotalBufferSize: 200_000_000 });
  await tab.send("Page.setBypassCSP", { enabled: true });
  await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  await tab.send("Page.navigate", { url });
  // the page's opening reads (and their retries) count as history, not as new arrivals
  let settled = false;
  setTimeout(() => { settled = true; }, 25_000);
  while (Date.now() - start < DURATION * 1000) {
    await sleep(500);
    const p = await tab.ev(PROBE).catch(() => null);
    if (!p) continue;
    const now = Date.now();
    const inList = new Set(p.tx);
    // tape lag: how old the newest trade in the LIST is, every 5 s after the page settled
    if (settled && now - lastLag >= 5000) {
      lastLag = now;
      let newest = 0;
      for (const [tx, r] of trades) if (inList.has(tx) && r.time > newest) newest = r.time;
      if (newest) lags.push(now / 1000 - newest);
    }
    const inChart = p.onChart ? new Set(p.onChart) : null;
    for (const [tx, r] of trades) {
      if (!r.list && inList.has(tx)) r.list = now;
      if (!r.chart && inChart?.has(tx)) r.chart = now;
    }
  }
  // BEFORE: a GT-drawn chart holds the trade once a GT candle answer covers its bucket; Starknet's
  // page merged its trades into its own candles (= the list time).
  for (const [, r] of trades) {
    if (r.chart) continue;
    if (sn && r.list) { r.chart = r.list; r.est = true; continue; }
    const cov = gtCover.find(([at, newest, iv]) => at >= r.net - 0 && newest >= Math.floor(r.time / iv) * iv);
    if (cov) { r.chart = cov[0]; r.est = true; }
  }
  const hidden = await tab.ev("document.hidden").catch(() => null);
  await tab.close();
  // only trades MADE while the page was open and settled (block time after it), timed from their block
  const rows = [...trades.values()].filter((r) => !r.initial && r.time * 1000 >= start + 25_000);
  const lat = (k) => rows.filter((r) => r[k]).map((r) => (r[k] - r.time * 1000) / 1000).sort((a, b) => a - b);
  const med = (a) => (a.length ? a[Math.floor(a.length / 2)] : null);
  const L = lat("list"), C = lat("chart");
  const sl = [...lags].sort((a, b) => a - b);
  return { label, hidden, tapeLagMedianS: sl.length ? Math.round(sl[Math.floor(sl.length / 2)]) : null, tapeLagMaxS: sl.length ? Math.round(sl.at(-1)) : null, newTrades: rows.length, listN: L.length, listMedianS: med(L), listP90S: L.length ? L[Math.floor(L.length * 0.9)] : null, chartN: C.length, chartMedianS: med(C), chartP90S: C.length ? C[Math.floor(C.length * 0.9)] : null, chartEstimated: rows.some((r) => r.est), neverOnChart: rows.filter((r) => !r.chart).length };
}

const res = await Promise.all(PAGES.map(watch));
chrome.kill();
fs.writeFileSync(path.join(HERE, `latency-${LABEL}.json`), JSON.stringify(res, null, 1));
for (const r of res) console.log(JSON.stringify(r));
