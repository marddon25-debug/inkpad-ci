// pages.mjs <site> <out dir>: every INK page in a real Chrome, on a phone and on a computer. It looks, types and reads quotes;
// it has no wallet and never sends anything. Every line PASS, FAIL or NOTE.
import { chromium, devices } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
const [SITE, OUT] = process.argv.slice(2), B = `${SITE}/launchpad/ink`, own = new URL(SITE).host;
const POOL = "0x99C7A1C652Ee73379b0292318603de5636187743", CURVE = "0xd4F06E0bba99C5a8BE3FC1019Ac416507DD9759E", TO = ["0x000000000000000000000000000000000000dEaD", "0x4200000000000000000000000000000000000006"];
const OLD = [["uni", "pad"], ["stark", "pad"], ["arc", "pad"], ["zk", "pad"], ["0x", "vault"]].map((p) => p.join("")).join("|");
mkdirSync(OUT, { recursive: true });
let good = 0, bad = 0; const check = (ok, what) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}`); ok ? good++ : bad++; }, note = (w) => console.log(`NOTE ${w}`), one = (s, n = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = await f().catch(() => null); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 250)); } };
const api = new Map(), nodes = new Map();
const browser = await chromium.launch();
const LIST = [["home", ""], ["terminal", "/terminal"], ["token", `/token/${POOL}`], ["curve-token", `/token/${CURVE}`], ["launch", "/launch"], ["bundler", "/bundle"], ["bridge", "/bridge"], ["multisender", "/airdrop"], ["portfolio", "/portfolio"], ["tools", "/tools"], ["docs", "/docs"]];
const flows = {
  async token(p) {
    const box = p.locator("#ink-trade, .trade-panel").first(), amount = p.locator('input[aria-label^="Amount of"]').first();
    for (const [side, value] of [["Buy", "0.01"], ["Sell", "1000"]]) {
      await p.getByRole("group", { name: "Trade side" }).getByRole("button", { name: side }).first().click({ timeout: 10_000 });
      const t0 = Date.now(); await amount.fill(value);
      const said = await until(async () => { const t = one(await box.innerText(), 900); return /(You (get|receive)|Min(imum)?( received)?|≈)[^\d]{0,24}[\d,.]*[1-9]/i.test(t) ? t : null; }, 20_000);
      check(!!said, `quote to ${side.toLowerCase()} ${value}: ${said ? `${Date.now() - t0} ms` : "none in 20 s"}: ${one(said ?? await box.innerText().catch(() => ""), 420)}`);
    }
    const tab = p.getByRole("button", { name: /^Holders/ }).or(p.getByRole("tab", { name: /^Holders/ })).first();
    if (await tab.count()) { await tab.click({ timeout: 5000 }).catch(() => {}); const t = await until(async () => { const x = one(await p.locator('[aria-labelledby="ink-tape"], [data-ink-holders]').first().innerText(), 300); return /0x|%/.test(x) ? x : null; }, 15_000); check(!!t, `holders: ${t ?? "none in 15 s"}`); } else note("no holders tab on this page");
  },
  async bridge(p) {
    for (const way of ["in", "out"]) {
      if (way === "out") { const flip = p.locator('[data-ink-bridge] button, [data-ink-bridge-form] button').filter({ hasText: /^Out of Ink$/ }).or(p.locator('[data-ink-bridge] button[aria-label*="direction" i], [data-ink-bridge] button[aria-label*="flip" i], [data-ink-bridge] button[aria-label*="switch" i], [data-ink-bridge] button[aria-label*="reverse" i]')).first(); if (!(await flip.count())) { note("no switch of direction found"); return; } await flip.click({ timeout: 8000 }); await p.waitForTimeout(600); }
      const amount = p.locator('[data-ink-bridge-form] input[inputmode="decimal"], [data-ink-bridge] input[placeholder="0.0"]').first(), t0 = Date.now();
      await amount.fill(""); await amount.fill("0.01");
      const said = await until(async () => { const t = one(await p.locator("[data-ink-bridge], [data-ink-bridge-form]").first().innerText(), 1200); return /(You receive(?! \(updating)|To)\b[^\d]{0,60}0\.00[89]\d*/i.test(t) || (await p.evaluate(() => [...document.querySelectorAll("[data-ink-bridge-form] input")].some((i) => /^0\.00[89]/.test(i.value)))) ? t : null; }, 25_000);
      check(!!said, `bridge quote ${way === "in" ? "into Ink" : "out of Ink"}, 0.01 ETH: ${said ? `${Date.now() - t0} ms` : "none in 25 s"}: ${one(said ?? await p.locator("body").innerText(), 420)}`);
    }
  },
  async multisender(p) {
    await p.locator("[data-ink-airdrop-token]").first().fill(POOL, { timeout: 8000 }); await p.locator("[data-ink-airdrop-list]").first().fill(`${TO[0]} 1\n${TO[1]} 2.5`);
    const t = await until(async () => { const x = one(await p.locator("[data-ink-airdrop]").first().innerText(), 900); return /3\.5/.test(x) ? x : null; }, 12_000); check(!!t, `multisender adds up two lines to 3.5: ${one(t ?? await p.locator("body").innerText(), 360)}`);
  },
  async launch(p) { await p.getByPlaceholder("Token name").fill("Look Only", { timeout: 8000 }); await p.getByPlaceholder("TICKER").fill("LOOK"); await p.waitForTimeout(1500); note(`launch form: ${one(await p.locator("main").innerText(), 700)}`); },
};
for (const [view, opts] of [["computer", { viewport: { width: 1440, height: 900 } }], ["phone", { ...devices["Pixel 7"] }]]) {
  const ctx = await browser.newContext(opts);
  await Promise.all([0, 1].map(async (lane) => { for (const [name, path] of LIST.filter((_, i) => i % 2 === lane)) {
    const p = await ctx.newPage(), errs = [], failed = []; let asked = 0;
    p.on("console", (m) => { if (m.type() === "error") errs.push(one(m.text(), 260)); }); p.on("pageerror", (e) => errs.push(`page: ${one(e.message, 260)}`));
    p.on("requestfailed", (r) => { if (!/ABORTED/.test(r.failure()?.errorText ?? "")) failed.push(`${r.failure()?.errorText} ${r.url().slice(0, 140)}`); });
    p.on("requestfinished", async (r) => {
      const u = new URL(r.url()), s = (await r.response().catch(() => null))?.status() ?? 0, ms = Math.round(r.timing().responseEnd), put = (m, k) => { const e = m.get(k) ?? { n: 0, bad: 0, ms: [] }; e.n++; if (s >= 400 || !s) e.bad++; e.ms.push(ms); m.set(k, e); };
      if (u.host === own && u.pathname.includes("/api/")) { put(api, `${u.pathname.replace("/launchpad", "").replace(/0x[0-9a-fA-F]{40}/g, "<token>")} ${s}`); if (s >= 400) failed.push(`${s} ${u.pathname}${u.search}`.slice(0, 160)); }
      else if (u.host !== own && r.method() === "POST") { let say = ""; try { const b = JSON.parse(r.postData() ?? "null"); say = [...new Set((Array.isArray(b) ? b : [b]).map((x) => x?.method).filter(Boolean))].join("+"); } catch {} asked++; put(nodes, `${u.host} ${say || u.pathname.slice(0, 40)} ${s}`); }
      else if (u.host !== own) put(nodes, `${u.host} GET ${s}`);
    });
    const t0 = Date.now(), res = await p.goto(B + path, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e) => { failed.push(one(e.message)); return null; });
    await p.waitForLoadState("networkidle", { timeout: 9000 }).catch(() => {}); await p.waitForTimeout(700);
    const s = await p.evaluate((old) => { const re = new RegExp(old, "i"), body = document.body.innerText, attrs = [...document.querySelectorAll("[alt],[title],[aria-label],a[href]")].flatMap((e) => ["alt", "title", "aria-label", "href"].map((a) => e.getAttribute(a))).filter(Boolean); return { title: document.title, body, wide: document.documentElement.scrollWidth - innerWidth, old: [document.title, body, ...attrs, ...[...document.querySelectorAll("meta")].map((m) => m.content)].filter((t) => re.test(t)).map((t) => re.exec(t)[0]).length, icons: [...document.querySelectorAll('link[rel*="icon"]')].map((l) => l.getAttribute("href")), broken: [...document.images].filter((i) => i.complete && !i.naturalWidth && i.getAttribute("src") && i.getClientRects().length).map((i) => i.src.slice(0, 120)), chart: document.querySelectorAll('section[aria-label="Price chart"] canvas').length, rows: document.querySelectorAll('[aria-labelledby="ink-tape"] tbody tr, [aria-labelledby="ink-tape"] li').length, cards: document.querySelectorAll("[data-ink-card], [data-ink-row], [data-ink-term-row]").length }; }, OLD).catch((e) => ({ title: `not read: ${one(e.message)}`, body: "", wide: 0, old: 0, icons: [], broken: [], chart: 0, rows: 0, cards: 0 }));
    writeFileSync(`${OUT}/${view}-${name}.txt`, s.body);
    check(res?.status() === 200 && /INK Launcher| on Ink\b/.test(s.title) && s.body.length > 120, `${view} ${name}: answers (${res?.status() ?? "nothing"}, "${s.title}", ${Date.now() - t0} ms to quiet, chart ${s.chart}, trades ${s.rows}, tokens ${s.cards}, asked nodes ${asked} times)`);
    check(!errs.length && !failed.length, `${view} ${name}: no error in the console, nothing failed${errs.length || failed.length ? `: ${[...new Set([...errs, ...failed])].slice(0, 5).join(" || ")}` : ""}`);
    check(!s.old && !s.broken.length && s.wide <= 0, `${view} ${name}: no other brand's name (${s.old}), no broken picture (${s.broken.join(", ") || 0}), nothing past the side (${s.wide} px)`);
    if (name === "home") note(`icons: ${s.icons.join(", ")}`);
    if (view === "computer" && flows[name === "terminal" ? "token" : name]) await flows[name === "terminal" ? "token" : name](p).catch((e) => check(false, `${view} ${name}: the flow stopped: ${one(e.message)}`));
    await p.screenshot({ path: `${OUT}/${view}-${name}.png`, fullPage: view === "phone" && name !== "terminal" }).catch(() => {});
    await p.close();
  } }));
  await ctx.close();
}
await browser.close();
const mid = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
for (const [head, m] of [["server", api], ["outside", nodes]]) for (const [k, e] of [...m].sort((a, b) => b[1].n - a[1].n)) console.log(`${head} ${k}: ${e.n} times, ${mid(e.ms)} ms in the middle, ${Math.max(...e.ms)} at most${e.bad ? `, ${e.bad} FAILED` : ""}`);
console.log(`${good} passed, ${bad} failed`);
