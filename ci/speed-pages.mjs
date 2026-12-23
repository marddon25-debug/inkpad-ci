// How fast INK Launcher is on a phone: one build of the site, started here, read by a real Chrome that is slowed down to a
// middling phone (processor 4 times slower) on a slow line (1.6 Mbit/s, 150 ms). Reads only, nothing is signed or sent.
//   node pages.mjs <name> <out.json>        (run from launchpad/web, the site on :3112)
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire(process.cwd() + "/"), { chromium } = require("playwright");
const [name, out] = process.argv.slice(2), ROOT = "http://127.0.0.1:3112/launchpad", T99 = "0x99C7A1C652Ee73379b0292318603de5636187743";
const pause = (ms) => new Promise((r) => setTimeout(r, ms)), mid = (l) => { const s = l.filter((x) => x !== null && x >= 0).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const said = { name, api: {}, pages: {} };

// ── the server's own answers: the first ever, and right after ──
for (const p of [`/api/token/${T99}/trades`, `/api/token/${T99}/market`, "/api/ink-board", "/api/tokens?chain=ink-mainnet", "/api/ink-market", `/api/token/${T99}`]) {
  const l = [];
  for (let i = 0; i < 4; i++) {
    const t = performance.now(); let s = 0, n = 0;
    try { const r = await fetch(ROOT + p, { signal: AbortSignal.timeout(60_000) }); s = r.status; n = (await r.arrayBuffer()).byteLength; } catch (e) { s = String(e.name); }
    l.push({ ms: Math.round(performance.now() - t), status: s, bytes: n });
  }
  said.api[p] = l; console.log(`API ${name} ${p.replace(T99, "T99")}: first ${l[0].ms} ms (${l[0].status}), then ${mid(l.slice(1).map((x) => x.ms))} ms, ${Math.round(l[3].bytes / 1024)} KB`);
}

const browser = await chromium.launch();
/** What is looked for on each page: name -> selector (or a function in the page). */
const PAGES = {
  home: ["/ink", { "a token card": "[data-ink-card], [data-ink-row]" }],
  terminal: ["/ink/terminal", { "the price": "[data-ink-price]", "the trade box": "#trade-amount", "the chart": 'section[aria-label="Price chart"] canvas' }],
  // (without a token named, the version before opens a token of its own with 14 trades and this one the most traded of all of Ink)
  same: [`/ink/terminal?t=${T99}`, { "the price": "[data-ink-price]", "the trade box": "#trade-amount", "the chart": 'section[aria-label="Price chart"] canvas' }],
  token: [`/ink/token/${T99}`, { "the price": "[data-ink-price]", "the trade box": "#trade-amount", "the chart": 'section[aria-label="Price chart"] canvas', "a trade": '[aria-labelledby="ink-tape"] tbody tr, [data-ink-tape] li' }],
  launch: ["/ink/launch", { "the form": "[data-ink-f]" }],
  bridge: ["/ink/bridge", { "the amount field": '[data-ink-bridge] input[placeholder="0.0"]' }],
  bundle: ["/ink/bundle", { "its first button": "main button" }],
  portfolio: ["/ink/portfolio", { "its connect button": "[data-ink-portfolio-connect], main button" }],
};
async function visit(path, looks, slow, rest = false) {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  try {
    const pg = await c.newPage(), cdp = await c.newCDPSession(pg), kind = new Map(), bytes = {}, n = { all: 0, api: 0, chain: 0 };
    await cdp.send("Network.enable");
    if (slow) { await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 1_600_000 / 8, uploadThroughput: 750_000 / 8 }); await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 }); }
    cdp.on("Network.requestWillBeSent", (e) => { const u = e.request.url; if (!/^https?:/.test(u) || e.request.method === "OPTIONS") return; n.all++; if (u.startsWith(`${ROOT}/api/`)) n.api++; else if (/inkonchain|drpc|tenderly|thirdweb/.test(u)) { let k = 1; try { const b = JSON.parse(e.request.postData); k = Array.isArray(b) ? b.length : 1; } catch { /* one */ } n.chain += k; } });
    cdp.on("Network.responseReceived", (e) => kind.set(e.requestId, e.type));
    cdp.on("Network.loadingFinished", (e) => { const t = kind.get(e.requestId) ?? "Other"; bytes[t] = (bytes[t] ?? 0) + e.encodedDataLength; });
    await pg.addInitScript((looks) => {
      window.__lcp = 0; window.__busy = 0; window.__seen = {};
      new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__busy += Math.max(0, e.duration - 50); }).observe({ type: "longtask", buffered: true });
      const look = () => { for (const [k, s] of Object.entries(looks)) if (!(k in window.__seen)) { const e = document.querySelector(s); if (e && e.getClientRects().length) window.__seen[k] = Math.round(performance.now()); } if (Object.keys(looks).some((k) => !(k in window.__seen))) requestAnimationFrame(look); }; // (and then no more: a page that is asked for every picture is never quiet)
      look();
    }, looks);
    await pg.goto(ROOT + path, { waitUntil: "load", timeout: 90_000 });
    for (let i = 0; i < 100 && !(await pg.evaluate((l) => Object.keys(l).every((k) => k in window.__seen), looks)); i++) await pause(200);
    await pause(3_000);
    const m = await pg.evaluate(() => ({ first: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? -1), largest: Math.round(window.__lcp), busy: Math.round(window.__busy), seen: window.__seen }));
    const r = { ...m, kb: Object.fromEntries(Object.entries(bytes).map(([k, v]) => [k, Math.round(v / 1024)])), asks: { ...n } };
    r.kb.all = Math.round(Object.values(bytes).reduce((a, b) => a + b, 0) / 1024);
    if (rest) { // how much of ten quiet seconds the page keeps the (slowed) processor busy
      const work = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
      await cdp.send("Performance.enable"); await pause(6_000);
      const a = await work(); await pause(10_000); const b = await work(), ms = (k) => Math.round((b[k] - a[k]) * 1000);
      r.rest = { all: ms("TaskDuration"), scripts: ms("ScriptDuration"), styles: ms("RecalcStyleDuration") + ms("LayoutDuration") };
    }
    if ("the trade box" in looks) { // a price for 0.01 ETH, and what an open page asks in half a minute
      try {
        const box = pg.locator("#trade-amount").first(); await box.scrollIntoViewIfNeeded({ timeout: 10_000 });
        await box.click({ timeout: 10_000 }).catch(() => {}); await pg.evaluate(() => { window.__t0 = 0; document.querySelector("#trade-amount").addEventListener("input", () => { window.__t0 = performance.now(); window.__q = 0; const w = () => { const t = document.querySelector("[data-trade-summary]")?.innerText ?? ""; const f = t.match(/≈\s*[\d.,]+/); if (f && !/estimate/i.test(t)) window.__q = performance.now(); else requestAnimationFrame(w); }; w(); }, { once: true }); });
        await box.fill("0.01", { timeout: 10_000 });
        for (let i = 0; i < 75 && !(await pg.evaluate(() => window.__q)); i++) await pause(200);
        r.quote = await pg.evaluate(() => (window.__q ? Math.round(window.__q - window.__t0) : null)); r.quoteText = await pg.evaluate(() => document.querySelector("[data-trade-summary]")?.innerText.replace(/\s+/g, " ").slice(0, 160) ?? "-");
        await box.fill("", { timeout: 10_000 }); await pause(1_000);
        const a = { ...n }; await pause(30_000); r.halfMinute = { api: n.api - a.api, chain: n.chain - a.chain };
      } catch (e) { r.quote = null; r.trouble = String(e.message).split("\n")[0].slice(0, 160); }
    }
    return r;
  } finally { await c.close(); }
}
for (const [page, [path, looks]] of Object.entries(PAGES)) {
  try {
    await visit(path, looks, false); // (the server and its kept pages are warm, as for everybody but the first visitor)
    const runs = []; for (let i = 0; i < 3; i++) runs.push(await visit(path, looks, true, i === 0));
    const m = { first: mid(runs.map((r) => r.first)), largest: mid(runs.map((r) => r.largest)), busy: mid(runs.map((r) => r.busy)), seen: Object.fromEntries(Object.keys(looks).map((k) => [k, mid(runs.map((r) => r.seen[k] ?? null))])), kb: runs[1].kb, asks: runs[1].asks, quote: mid(runs.map((r) => r.quote ?? null)), halfMinute: runs[1].halfMinute, quoteText: runs[1].quoteText, trouble: runs.map((r) => r.trouble).find(Boolean) };
    said.pages[page] = { m, runs }; if (runs[0].rest) console.log(`REST ${name} ${page}: of ten quiet seconds ${runs[0].rest.all} ms of work (scripts ${runs[0].rest.scripts}, styles ${runs[0].rest.styles})`);
    console.log(`PAGE ${name} ${page}: first paint ${m.first}, largest ${m.largest}, busy ${m.busy} ms | ${Object.entries(m.seen).map(([k, v]) => `${k} ${v ?? "-"}`).join(", ")} | KB ${JSON.stringify(m.kb)} | asks ${JSON.stringify(m.asks)}${m.quote !== null || m.trouble ? ` | a price ${m.quote ?? "-"} ms (${m.quoteText ?? m.trouble}) | half a minute ${JSON.stringify(m.halfMinute)}` : ""}`);
  } catch (e) { console.log(`PAGE ${name} ${page}: not measured, ${String(e.message).split("\n")[0]}`); }
}
// ── from the press to the wallet's window ──
// A stand-in wallet with the address of somebody who holds the token (taken from its trades). It answers what a wallet is asked and
// refuses to sign: the moment it is asked is all that is noted.
const NODE = "https://rpc-gel.inkonchain.com";
const ask = async (method, params) => (await (await fetch(NODE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
const SHIM = ({ me, node }) => {
  let on = false; const subs = {}, emit = (e, v) => (subs[e] ?? []).forEach((f) => { try { f(v); } catch { /* theirs */ } });
  const no = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
  const provider = {
    isMetaMask: true, _metamask: { isUnlocked: async () => true },
    on: (e, f) => { (subs[e] ??= []).push(f); return provider; }, removeListener: (e, f) => { subs[e] = (subs[e] ?? []).filter((x) => x !== f); return provider; },
    request: async ({ method, params }) => {
      if (method === "eth_accounts") return on ? [me] : [];
      if (method === "eth_requestAccounts") { on = true; setTimeout(() => emit("accountsChanged", [me]), 0); return [me]; }
      if (/^wallet_(request|get)Permissions$/.test(method)) { if (method[7] === "r") on = true; return on ? [{ parentCapability: "eth_accounts" }] : []; }
      if (method === "eth_chainId") return "0xdef1"; if (method === "net_version") return "57073";
      if (/^wallet_(switch|add)EthereumChain$/.test(method)) return null;
      if (/^(eth_sendTransaction|eth_signTypedData_v4|personal_sign|wallet_sendCalls)$/.test(method)) { (window.__asked ??= []).push([method, performance.now(), params?.[0]?.to ?? ""]); throw no(); }
      const r = await (await fetch(node, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) })).json();
      if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code }); return r.result;
    },
  };
  window.ethereum = provider;
  const info = { uuid: "stand-in", name: "MetaMask", rdns: "io.metamask", icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>') };
  const tell = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", tell); tell();
  document.addEventListener("click", () => { window.__pressed = performance.now(); }, true);
};
try {
  const body = await (await fetch(`${ROOT}/api/token/${T99}/trades`)).json(), rows = Array.isArray(body) ? body : body.trades ?? body.data ?? [];
  let me = null; for (const w of [...new Set(rows.map((r) => r.trader))].reverse()) {
    if (!/^0x[0-9a-f]{40}$/i.test(w ?? "")) continue;
    const [eth, held, code] = await Promise.all([ask("eth_getBalance", [w, "latest"]), ask("eth_call", [{ to: T99, data: "0x70a08231" + w.slice(2).toLowerCase().padStart(64, "0") }, "latest"]), ask("eth_getCode", [w, "latest"])]);
    if (code === "0x" && BigInt(eth) > 20_000_000_000_000_000n && BigInt(held) > 10n ** 22n) { me = w; break; }
  }
  if (!me) throw new Error("nobody holds enough of both");
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await c.addInitScript(SHIM, { me, node: NODE });
  const pg = await c.newPage(), cdp = await c.newCDPSession(pg);
  await pg.goto(`${ROOT}/ink/token/${T99}`, { waitUntil: "load", timeout: 90_000 });
  const off = pg.locator('button[aria-label="Connect wallet"]:visible'), pick = pg.getByRole("button", { name: /MetaMask/ }).first();
  await off.first().click({ timeout: 30_000 });
  for (let i = 0; i < 100 && (await off.count()); i++) { if (await pick.isVisible().catch(() => false)) await pick.click({ timeout: 3_000 }).catch(() => {}); await pause(200); }
  if (await off.count()) throw new Error("not connected");
  await pg.keyboard.press("Escape"); await pause(1_500);
  await cdp.send("Network.enable"); await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 1_600_000 / 8, uploadThroughput: 750_000 / 8 }); await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  said.press = {};
  for (const [side, amount] of [["buy", "0.005"], ["sell", "5000"]]) {
    await pg.getByRole("group", { name: "Trade side" }).getByRole("button", { name: side }).click();
    const l = [], first = [];
    for (const wait of [700, 2_600, 4_200]) { // (people press at any moment after the price has come)
      await pg.locator("#trade-amount").first().fill(""); await pause(300); await pg.locator("#trade-amount").first().fill(amount);
      const go = pg.locator(side === "buy" ? "button.btn-lg.btn-primary" : "button.btn-lg.btn-danger").last();
      for (let i = 0; i < 100 && !((await go.isEnabled().catch(() => false)) && /[\d.,]+\s*[KMB]?/.test(await pg.locator("[data-trade-summary]").first().innerText().catch(() => ""))); i++) await pause(100);
      await pause(wait);
      const n = await pg.evaluate(() => (window.__asked ??= []).length); await go.click({ timeout: 15_000 });
      for (let i = 0; i < 300 && (await pg.evaluate(() => window.__asked.length)) === n; i++) await pause(100);
      const r = await pg.evaluate((n) => (window.__asked[n] ? [Math.round(window.__asked[n][1] - window.__pressed), window.__asked[n][0]] : null), n);
      l.push(r ? r[0] : null); first.push(r?.[1] ?? "-"); await pause(2_500);
    }
    said.press[side] = l; console.log(`PRESS ${name} ${side}: to the wallet's window ${l.map((x) => x ?? "-").join(" / ")} ms (${[...new Set(first)].join(", ")})`);
  }
  await c.close();
} catch (e) { console.log(`PRESS ${name}: not measured, ${String(e.message).split("\n")[0]}`); }
writeFileSync(out, JSON.stringify(said));
await browser.close();
