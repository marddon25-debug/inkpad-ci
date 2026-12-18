// Opt-in browser check (network, not in npm test): per chain, the token pages' charts against their own
// trades, in Chrome for Testing over CDP (Page.setBypassCSP; the local build under a .test host via
// --host-resolver-rules). Production (BEFORE) exposes only the newest painted bar; a build with
// PriceChart's `__chart` debug handle (AFTER) is checked candle by candle on every timeframe.
//   BASE=https://pad.club/launchpad SN_BASE=https://starkpad.fun/launchpad LABEL=before node scripts/chart-trades-browser.mjs
//   (isolated build: NEXT_DIST_DIR=.next-chart ... next build && next start -p 5394)
//   BASE=http://chart.test:5394/launchpad LABEL=after node scripts/chart-trades-browser.mjs
// Env: CHROME (Chrome for Testing binary), MEDIA (screenshot dir, default ../brand-qa), OUT (results dir),
// ONLY=arc,bsc (chains), WARM=0 (skip the server warm-up).
// Per page: C = candles drawn; L = every trade of the last 24 h (else the whole tape) inside its candle
// on the shown timeframe (after: on all six); M = buy/sell markers drawn; P = a new trade (injected into
// the page's own trade API answer) on the chart within one poll.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.env.BASE;
const SN_BASE = process.env.SN_BASE || BASE;
const LABEL = process.env.LABEL || "run";
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const PROXY = new Set((process.env.PROXY_SHAPES || "").split(",").filter(Boolean));
const PROXY_BASE = process.env.PROXY_BASE || "";
const HERE = process.env.OUT || path.join(os.tmpdir(), "chart-trades-browser");
fs.mkdirSync(HERE, { recursive: true });
const MEDIA = process.env.MEDIA || path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "brand-qa");
const CHROME = process.env.CHROME || `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const PORT = 9300 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TFS = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };

// [chain, page path, the page's trade API (relative), its shape, poll seconds]
const PAGES = [
  ["arc", "/token/0xc2dDB36c3210d05d00e41216698210B6cA66C439?chain=arc-mainnet", "/api/token/0xc2dDB36c3210d05d00e41216698210B6cA66C439/trades", "pad", 5],
  ["arc", "/terminal/0x4f7dc89dc44ad08c20d9680d2ee9cfad69bfda55?chain=arc-mainnet", "/api/terminal/0x4f7dc89dc44ad08c20d9680d2ee9cfad69bfda55", "terminal", 8],
  ["robinhood", "/terminal/0xb2d1fa50508550b3488c0e9860d1f08937a29145?chain=robinhood", "/api/terminal/0xb2d1fa50508550b3488c0e9860d1f08937a29145", "terminal", 8],
  ["bsc", "/token/0x15161CAb7775dA1932cDb3a7DD5e8E0322e2a052?chain=bsc-mainnet", "/api/token/0x15161CAb7775dA1932cDb3a7DD5e8E0322e2a052/trades", "pad", 5],
  ["bsc", "/terminal/0xa991f61940095aea0724ef54077223b048c5cf7b?chain=bsc-mainnet", "/api/terminal/0xa991f61940095aea0724ef54077223b048c5cf7b", "terminal", 8],
  ["base", "/terminal/0x07b3d902783c3c12b077508c3b5c00113d1291d0?chain=base-mainnet", "/api/terminal/0x07b3d902783c3c12b077508c3b5c00113d1291d0", "terminal", 8],
  ["monad", "/terminal/0xaca92e438df0b2401ff60da7e4337b687a2435da?chain=monad-mainnet", "/api/terminal/0xaca92e438df0b2401ff60da7e4337b687a2435da", "terminal", 8],
  ["zksync", "/terminal/0x5a7d6b2f92c77fad6ccabd7ee0624e64907eaf3e?chain=zksync-mainnet", "/api/terminal/0x5a7d6b2f92c77fad6ccabd7ee0624e64907eaf3e", "terminal", 8],
  ["starknet", "/terminal/0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb?chain=starknet", "/api/terminal/0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb", "terminal", 5, true],
  ["starknet", "/terminal/0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d?chain=starknet", "/api/terminal/0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "terminal", 5, true],
  ["sui-testnet", "/token/0xf737f4197125b244a429f28fd9a6aa9a41688607f8fcf724f152551586af4824?chain=sui", "/api/token/0xf737f4197125b244a429f28fd9a6aa9a41688607f8fcf724f152551586af4824/trades", "pad", 5],
  ["near-testnet", "/near/b159794.pad-near-r3.testnet?chain=near-testnet", "/api/near/trades", "near", 8],
  ["stellar-testnet", "/token/CC26ZOFCF363ISODIU3SXPVNE5XTU3XGL5EAZYYWFFN7OR6OZ444LVUT?chain=stellar-testnet", "/api/stellar/trades", "stellar", 8],
].filter((p) => !ONLY || ONLY.includes(p[0]));

// ── CDP ────────────────────────────────────────────────────────────────────────────────────────
const prof = path.join(HERE, `profile-${LABEL}`);
fs.rmSync(prof, { recursive: true, force: true });
const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${prof}`, "--window-size=1440,1100",
  // the local build under a .test host name (a local development host), the production hosts untouched
  "--host-resolver-rules=MAP chart.test 127.0.0.1", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
], { stdio: "ignore" });
let ver = null;
for (let i = 0; i < 60 && !ver; i++) { await sleep(250); ver = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()).catch(() => null); }
if (!ver) throw new Error("chrome did not start");

async function openTab() {
  const t = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const wait = new Map();
  const handlers = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && wait.has(m.id)) { const w = wait.get(m.id); wait.delete(m.id); m.error ? w.j(new Error(m.error.message)) : w.r(m.result); }
    else if (m.method) for (const h of handlers) h(m);
  };
  const send = (method, params = {}) => new Promise((r, j) => { const i = ++id; wait.set(i, { r, j }); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "eval failed");
    return r.result.value;
  };
  return { send, ev, on: (h) => handlers.push(h), close: async () => { ws.close(); await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {}); } };
}

// ── the injected trade (one per page): the page's own API answer plus a trade made "now" ────────────
const SYN_TX = "0x5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f5e1f";
function inject(shape, body, now) {
  const j = JSON.parse(body);
  const k = 1.37;
  if (shape === "pad") {
    const tr = j.trades ?? [];
    const last = [...tr].sort((a, b) => a.time - b.time).at(-1);
    if (!last) return null;
    tr.push({ ...last, time: now, side: "sell", priceBase: last.priceBase * k, baseAmount: last.baseAmount || 1, txHash: SYN_TX });
    return { body: JSON.stringify(j), price: last.priceBase * k };
  }
  if (shape === "terminal") {
    const tr = j.trades ?? [];
    // (a fill of the main pool: Starknet's chart draws one pair, a side pool's fill is left out)
    const n = new Map();
    for (const t of tr) n.set(t.pool ?? "", (n.get(t.pool ?? "") ?? 0) + 1);
    const main = [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
    const last = [...tr].reverse().find((t) => (t.pool ?? "") === main);
    if (!last) return null;
    tr.push({ ...last, time: now, side: "sell", priceUsd: last.priceUsd * k, valueUsd: last.valueUsd || 1, txHash: SYN_TX });
    j.at = Date.now();
    return { body: JSON.stringify(j), price: last.priceUsd * k };
  }
  if (shape === "near") {
    const tr = j.trades ?? [];
    const last = [...tr].sort((a, b) => a.seq - b.seq).at(-1);
    if (!last) return null;
    tr.push({ ...last, seq: last.seq + 1, tsMs: now * 1000, isBuy: false, vN: (BigInt(last.vN) * 137n / 100n).toString(), txHash: SYN_TX });
    return { body: JSON.stringify(j), price: null };
  }
  if (shape === "stellar") {
    const tr = j.trades ?? [];
    const last = tr.at(-1);
    if (!last) return null;
    tr.push({ ...last, id: "synthetic", ts: now, isBuy: false, vN: (BigInt(last.vN) * 137n / 100n).toString(), tx: SYN_TX });
    return { body: JSON.stringify(j), price: null };
  }
  return null;
}

// ── checks ───────────────────────────────────────────────────────────────────────────────────────
function outside(bars, trades, interval) {
  const iv = interval > 0 ? interval : 1;
  const byT = new Map(bars.map((b) => [b.time, b]));
  return trades.filter((t) => {
    const c = byT.get(Math.floor(t.time / iv) * iv);
    const s = Math.abs(t.price) * 1e-9;
    return !c || t.price < c.low - s || t.price > c.high + s;
  });
}
const STATE = `(() => {
  const h = document.querySelector("[data-price-chart]") || document.querySelector("[data-last-time]");
  if (!h) return null;
  const tfBtn = [...document.querySelectorAll("button[aria-pressed='true']")].map((b) => b.textContent.trim()).find((t) => /^(tick|1m|5m|15m|1h|4h|1d)$/.test(t)) || "";
  const tfAll = [...document.querySelectorAll("button")].map((b) => ({ t: b.textContent.trim(), d: b.disabled })).filter((b) => /^(1m|5m|15m|1h|4h|1d)$/.test(b.t));
  const c = h.__chart;
  return { lastTime: Number(h.dataset.lastTime || 0), lastClose: Number(h.dataset.lastClose || 0), paintedAt: Number(h.dataset.paintedAt || 0),
    markers: h.dataset.markers === undefined ? null : Number(h.dataset.markers), tf: tfBtn, tfEnabled: tfAll.filter((b) => !b.d).map((b) => b.t), tfAll: tfAll.map((b) => b.t),
    chart: c ? { tf: c.tf, interval: c.interval, bars: c.bars.map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close })), trades: c.trades.map((t) => ({ time: t.time, price: t.price, txHash: t.txHash || "", side: t.side })), markers: c.markers.length } : null };
})()`;

// Warm the server first (production is warm and serves KV snapshots; a cold local server's first Arc
// read takes 1-2 min): every page's own reads, concurrently, up to 3 min.
const apiOf = (base, pth, api, shape) => {
  const u = new URL(`${base}${pth}`);
  const root = `${u.origin}${u.pathname.replace(/\/(token|terminal|near)\/.*$/, "")}`;
  const tok = pth.split("/")[2].split("?")[0];
  const q = shape === "pad" || shape === "terminal" ? `?chain=${u.searchParams.get("chain")}` : shape === "near" ? `?chain=near-testnet&token=${tok}` : `?chain=stellar-testnet&token=${tok}`;
  return [`${root}${api}${q}`, shape === "pad" ? `${root}${api.replace(/\/trades$/, "")}${q}` : null].filter(Boolean);
};
if (process.env.WARM !== "0") {
  // (node resolves the .test host itself: the browser's resolver rule does not apply here)
  const urls = PAGES.flatMap(([, pth, api, shape, , sn]) => apiOf(sn ? SN_BASE : BASE, pth, api, shape)).map((u) => u.replace("//chart.test:", "//127.0.0.1:"));
  const t0 = Date.now();
  // one pass, every read at once (up to 3 min: a cold Arc sweep is slow), then what each answered
  const got = await Promise.all(urls.map((u) => fetch(u, { signal: AbortSignal.timeout(180_000) }).then(async (x) => `${x.status} ${(await x.text()).length}b`).catch((e) => String(e.message))));
  console.log(`warmed ${urls.length} reads in ${Math.round((Date.now() - t0) / 1000)} s`);
  urls.forEach((u, i) => console.log(`  ${got[i]}  ${u.replace(/^https?:\/\/[^/]+/, "")}`));
}
const rows = [];
const GTNET = { arc: "arc", robinhood: "robinhood", bsc: "bsc", base: "base", monad: "monad", zksync: "zksync" };
for (const [chain, pth, api, shape, pollAfter, sn] of PAGES) {
  const poll = LABEL === "before" && (shape === "near" || shape === "stellar") ? 20 : pollAfter;
  const base = sn ? SN_BASE : BASE;
  const url = `${base}${pth}`;
  const tab = await openTab();
  const row = { chain, page: pth.split("?")[0].replace(/^\/(\w+)\/(.{10}).*/, "/$1/$2…"), C: "FAIL", L: "FAIL", M: "FAIL", P: "FAIL", note: "" };
  try {
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    await tab.send("Page.setBypassCSP", { enabled: true });
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
    // intercept the page's own trade API (answers are passed through until the live check starts)
    let injectAt = 0, injected = null;
    await tab.send("Fetch.enable", { patterns: [{ urlPattern: `*${api}*`, requestStage: "Response" }] });
    tab.on(async (m) => {
      if (m.method !== "Fetch.requestPaused") return;
      const p = m.params;
      try {
        // PROXY_SHAPES=stellar PROXY_BASE=<production>: that API is answered by production (the
        // local server cannot reach the network's RPC); the page's own client code is still the one tested
        const proxied = PROXY.has(shape) && PROXY_BASE ? await fetch(p.request.url.replace(/^https?:\/\/[^/]+\/launchpad/, PROXY_BASE), { signal: AbortSignal.timeout(30_000) }).then((r) => (r.ok ? r.text() : null)).catch(() => null) : null;
        if (proxied && !injectAt) {
          await tab.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(proxied).toString("base64") });
          return;
        }
        if (injectAt && (p.responseStatusCode === 200 || proxied)) {
          const b = proxied ? { body: proxied, base64Encoded: false } : await tab.send("Fetch.getResponseBody", { requestId: p.requestId });
          const body = b.base64Encoded ? Buffer.from(b.body, "base64").toString("utf8") : b.body;
          const r = inject(shape, body, injectAt);
          if (r) {
            if (!injected) injected = { ...r, at: Date.now() };
            await tab.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }, { name: "access-control-allow-origin", value: "*" }], body: Buffer.from(r.body).toString("base64") });
            return;
          }
        }
        await tab.send("Fetch.continueRequest", { requestId: p.requestId });
      } catch { await tab.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {}); }
    });
    await tab.send("Page.navigate", { url });
    let st = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 70_000) {
      st = await tab.ev(STATE).catch(() => null);
      if (st && st.lastTime > 0 && (!st.chart || st.chart.bars.length)) break;
      await sleep(1000);
    }
    await sleep(4000); // the trades and the indexer's candles settle
    st = await tab.ev(STATE).catch(() => st);
    if (!st || !(st.lastTime > 0)) {
      row.note = "no chart on the page";
      row.L = row.M = row.P = "-";
      throw new Error("skip");
    }
    row.C = "PASS";
    // the page's trade list, from its own API (same origin)
    const apiUrl = `${new URL(url).origin}${new URL(url).pathname.replace(/\/(token|terminal|near)\/.*$/, "")}${api}${shape === "pad" ? `?chain=${new URL(url).searchParams.get("chain")}` : shape === "terminal" ? `?chain=${new URL(url).searchParams.get("chain")}` : shape === "near" ? `?chain=near-testnet&token=${pth.split("/")[2].split("?")[0]}` : `?chain=stellar-testnet&token=${pth.split("/")[2].split("?")[0]}`}`;
    const listed = await tab.ev(`fetch(${JSON.stringify(apiUrl)}).then(r=>r.json()).then(j=>(j.trades||[]).length).catch(()=>-1)`);
    const now = Date.now() / 1000;
    // TRUTH: the newest trade GeckoTerminal saw in the token's pool (EVM chains): the page's own pool,
    // else GeckoTerminal's top pool for the token.
    let truth = null;
    if (GTNET[chain]) {
      const tokenAddr = pth.split("/")[2].split("?")[0].toLowerCase();
      const poolExpr = shape === "pad" ? `fetch(${JSON.stringify(apiUrl.replace(/\/trades\?/, "?"))}).then(r=>r.json()).then(j=>j.token?.pool||"")` : `fetch(${JSON.stringify(apiUrl)}).then(r=>r.json()).then(j=>j.pair?.address||"")`;
      truth = await tab.ev(`(async () => {
        const GT = "https://api.geckoterminal.com/api/v2/networks/${GTNET[chain]}";
        let pool = (await ${poolExpr}.catch(()=>"")).toLowerCase();
        let tr = pool ? await fetch(GT + "/pools/" + pool + "/trades").then(r=>r.ok?r.json():null).catch(()=>null) : null;
        if (!tr?.data?.length) {
          const ps = await fetch(GT + "/tokens/${tokenAddr}/pools?page=1").then(r=>r.ok?r.json():null).catch(()=>null);
          pool = ps?.data?.[0]?.attributes?.address || "";
          tr = pool ? await fetch(GT + "/pools/" + pool + "/trades").then(r=>r.ok?r.json():null).catch(()=>null) : null;
        }
        const rows = (tr?.data||[]).map(x=>x.attributes).filter(a=>a.from_token_address?.toLowerCase()==="${tokenAddr}"||a.to_token_address?.toLowerCase()==="${tokenAddr}");
        if (!rows.length) return null;
        const a = rows.sort((x,y)=>Date.parse(y.block_timestamp)-Date.parse(x.block_timestamp))[0];
        const buy = a.to_token_address.toLowerCase()==="${tokenAddr}";
        return { time: Math.floor(Date.parse(a.block_timestamp)/1000), tx: a.tx_hash.toLowerCase(), priceUsd: Number(buy ? a.price_to_in_usd : a.price_from_in_usd), pool };
      })()`).catch(() => null);
    }
    if (st.chart) {
      // AFTER: the chart's own copy of the page's trades vs its bars, on every timeframe
      const fails = [];
      let checked = 0, recent24 = 0;
      for (const tf of Object.keys(TFS)) {
        await tab.ev(`(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === ${JSON.stringify(tf)}); b && b.click(); return !!b; })()`);
        let s2 = null;
        for (let i = 0; i < 8; i++) { await sleep(700); s2 = await tab.ev(STATE); if (s2?.chart?.tf === tf) break; }
        if (!s2?.chart || s2.chart.tf !== tf) { fails.push(`${tf}:no-switch`); continue; }
        await sleep(1500);
        s2 = await tab.ev(STATE);
        // every trade the page holds (N = its whole tape), the last 24 h counted apart
        const all = s2.chart.trades;
        const sample = all;
        recent24 = all.filter((t) => t.time >= now - 86400).length;
        checked = Math.max(checked, sample.length);
        const bad = outside(s2.chart.bars, sample, s2.chart.interval);
        if (bad.length) fails.push(`${tf}:${bad.length}/${sample.length}`);
      }
      // the indexer's newest trade is one of the chart's (by tx), or the chart holds a newer one
      let truthOk = true;
      if (truth) {
        const s4 = await tab.ev(STATE);
        const mine = s4.chart.trades;
        truthOk = mine.some((t) => (t.txHash || "").toLowerCase() === truth.tx) || mine.some((t) => t.time >= truth.time);
        if (!truthOk) fails.push(`indexer's newest trade (${Math.round((now - truth.time) / 60)} min ago) not on the chart`);
      }
      row.L = fails.length ? "FAIL" : "PASS";
      row.note = `${checked} trades (${recent24} in 24 h) checked x 6 TFs (page lists ${listed})${truth ? `; GT newest ${Math.round((now - truth.time) / 60)} min ago ${truthOk ? "on chart" : "MISSING"}` : ""}${fails.length ? `; outside: ${fails.join(" ")}` : ""}`;
      st = await tab.ev(STATE);
      row.M = st.chart.trades.length === 0 ? "-" : st.markers > 0 ? "PASS" : "FAIL";
      if (st.chart.trades.length === 0) row.L = "-";
    } else {
      // BEFORE: production exposes only the newest painted bar; the newest listed trade must be in it
      const newest = await tab.ev(`fetch(${JSON.stringify(apiUrl)}).then(r=>r.json()).then(j=>{const t=(j.trades||[]).map(x=>({time:x.time??x.ts??Math.floor((x.tsMs||0)/1000)})).sort((a,b)=>a.time-b.time); return t.length? t[t.length-1].time : 0}).catch(()=>0)`);
      const iv = TFS[st.tf] ?? 1;
      const newestAll = Math.max(newest || 0, truth?.time || 0);
      if (truth && truth.time > (newest || 0)) row.note = `GT newest ${Math.round((now - truth.time) / 60)} min ago, page list newest ${newest ? Math.round((now - newest) / 60) + " min ago" : "none"}; `;
      if (!newestAll) { row.L = "-"; row.note += `page lists ${listed} trades`; }
      else if (newestAll !== newest) {
        const inLast = Math.floor(newestAll / iv) * iv <= st.lastTime && st.lastTime < Math.floor(newestAll / iv) * iv + iv;
        row.L = inLast ? "PASS" : "FAIL";
        row.note += `newest candle ${st.tf || "?"} @ ${Math.round((now - st.lastTime) / 60)} min ago; TFs enabled ${st.tfEnabled.length}/${st.tfAll.length}`;
      }
      else {
        const inLast = Math.floor(newest / iv) * iv <= st.lastTime && st.lastTime < Math.floor(newest / iv) * iv + iv;
        row.L = inLast ? "PASS" : "FAIL";
        row.note = `newest trade ${Math.round((now - newest) / 60)} min ago, newest candle ${st.tf || "?"} @ ${Math.round((now - st.lastTime) / 60)} min ago; page lists ${listed}; TFs enabled ${st.tfEnabled.length}/${st.tfAll.length}`;
      }
      row.M = st.markers > 0 ? "PASS" : listed > 0 ? "FAIL" : "-";
    }
    // P: a trade made now, through the page's own poll
    const tfShort = st.chart ? "1m" : st.tf;
    if (st.chart) await tab.ev(`(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "1m"); b && b.click(); })()`);
    await sleep(1000);
    injectAt = Math.floor(Date.now() / 1000);
    const before = await tab.ev(STATE);
    let seenAt = 0;
    const deadline = Date.now() + (poll + 4) * 1000;
    while (Date.now() < deadline) {
      await sleep(500);
      const s3 = await tab.ev(STATE).catch(() => null);
      if (!s3) continue;
      if (s3.chart) {
        const t = s3.chart.trades.find((x) => x.txHash === SYN_TX);
        if (t && outside(s3.chart.bars, [t], s3.chart.interval).length === 0 && s3.markers > (before.markers ?? 0) - 1) { seenAt = Date.now(); break; }
      } else {
        const iv = TFS[tfShort] ?? 1;
        if (s3.lastTime === Math.floor(injectAt / iv) * iv && s3.paintedAt > before.paintedAt && (!injected?.price || Math.abs(s3.lastClose / before.lastClose - 1.37) < 0.05 || s3.lastClose !== before.lastClose)) { seenAt = Date.now(); break; }
      }
    }
    row.P = !injected ? "-" : seenAt ? "PASS" : "FAIL";
    if (injected && seenAt) row.note += `; new trade on chart ${((seenAt - injected.at) / 1000).toFixed(1)} s after its poll answered`;
    if (!injected) row.note += "; (no poll answer to inject into within the window)";
    const shot = await tab.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const file = path.join(MEDIA, `chart-${LABEL}-${chain}-${row.page.includes("terminal") ? "terminal" : "token"}${rows.filter((r) => r.chain === chain).length ? `-${rows.filter((r) => r.chain === chain).length + 1}` : ""}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
    row.shot = file;
  } catch (e) {
    if (e.message !== "skip") row.note = (row.note ? row.note + "; " : "") + `error: ${e.message}`;
  }
  rows.push(row);
  console.log(JSON.stringify(row));
  await tab.close();
}
chrome.kill();
fs.writeFileSync(path.join(HERE, `result-${LABEL}.json`), JSON.stringify(rows, null, 1));
console.log("\nchain            page               C     L     M     P     note");
for (const r of rows) console.log(`${r.chain.padEnd(16)} ${r.page.padEnd(18)} ${r.C.padEnd(5)} ${r.L.padEnd(5)} ${r.M.padEnd(5)} ${r.P.padEnd(5)} ${r.note}`);
