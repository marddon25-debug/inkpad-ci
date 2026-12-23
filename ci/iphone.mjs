// INK Launcher's pages in the real iPhone Safari: the iOS Simulator on GitHub's Mac opens the built site through this small
// proxy, which adds a probe to each page. The probe scrolls, taps, watches for script errors and says what it saw; this
// script then takes the screen's picture and sends the page on. Read only: the live contracts, no wallet, nothing signed.
//   node iphone.mjs <simulator id> <label> <all|short|wide>      (or "webkit" / "firefox": that engine on a machine without a Mac)
import http from "node:http";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";

const [udid, label, which] = process.argv.slice(2);
const SHOTS = process.env.SHOTS, PORT = 3113, UP = 3112, HOME = "/launchpad/ink";
mkdirSync(SHOTS, { recursive: true });
const TOKEN = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", T99 = "0x99C7A1C652Ee73379b0292318603de5636187743";
const all = [
  ["home", HOME, 0], ["home-waves", HOME, 900], ["home-tools", HOME, 2300], ["home-steps", HOME, 4300], ["home-fees", HOME, 6200], ["home-end", HOME, 99_999],
  ["terminal", `${HOME}/terminal`, 0], ["terminal-low", `${HOME}/terminal`, 900], ["token", `${HOME}/token/${TOKEN}`, 0], ["token-low", `${HOME}/token/${TOKEN}`, 900],
  ["launch", `${HOME}/launch`, 0], ["launch-form", `${HOME}/launch`, 420, "", "photo"], ["launch-advanced", `${HOME}/launch`, 1100, "[data-ink-adv-toggle]"],
  ["tools", `${HOME}/tools`, 0], ["bundler", `${HOME}/bundle`, 0], ["bridge", `${HOME}/bridge`, 0], ["bridge-many", `${HOME}/bridge`, 300, '[data-ink-bridge-who="many"]'],
  ["multisender", `${HOME}/airdrop`, 0], ["portfolio", `${HOME}/portfolio`, 0], ["docs", `${HOME}/docs`, 0],
  ["trade", `${HOME}/token/${T99}`, 0, "", "trade"], ["all-tokens", `${HOME}/terminal`, 0, "", "list"], ["bridge-quote", `${HOME}/bridge`, 0, "", "quote"],
  ["wallet", HOME, 0, "[data-ink-wallet] button"], ["more", HOME, 0, "[data-ink-tabbar] [data-ink-more] button"],
];
const few = new Set(["home", "home-waves", "terminal", "token", "launch-form", "launch-advanced", "bundler", "bridge", "portfolio", "wallet", "trade", "all-tokens", "bridge-quote"]);
const wide = new Set([...few, "home-steps", "terminal-low", "token-low", "tools", "multisender"]); // (a tablet, a phone on its side)
const steps = all.filter(([n]) => which === "all" || (which === "wide" ? wide : few).has(n)).map(([name, path, y, tap, act]) => ({ name, act, url: `http://127.0.0.1:${PORT}${path}?__id=${name}&__y=${y}${tap ? `&__tap=${encodeURIComponent(tap)}` : ""}${act ? `&__do=${act}` : ""}` }));

const PROBE = `(() => {
  const q = new URLSearchParams(location.search), id = q.get("__id"); if (!id) return;
  const errs = [], took = { n: 0, empty: [] }, wait = (ms) => new Promise((r) => setTimeout(r, ms));
  addEventListener("error", (e) => errs.push(String(e.message || (e.target && (e.target.currentSrc || e.target.src || e.target.href)) || "error").slice(0, 220)), true);
  addEventListener("unhandledrejection", (e) => errs.push("promise: " + String(e.reason && e.reason.message || e.reason).slice(0, 220)));
  new MutationObserver((ms) => { for (const { target: el } of ms) {
    if (el.dataset.live !== "on" || el.__seen) continue; el.__seen = true; took.n++;
    try { const y = document.createElement("canvas"); y.width = y.height = 100; const x = y.getContext("2d"); x.drawImage(el.querySelector("canvas"), 0, 0, 100, 100);
      const a = x.getImageData(0, 0, 100, 100).data; let ink = 0; for (let i = 3; i < a.length; i += 4) if (a[i] > 8) ink++; if (ink < 100) took.empty.push(el.dataset.inkScene || "sea"); } catch (e) { errs.push("probe: " + e.message); }
  } }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-live"] });
  // a phone's photo picked as a token's logo: Safari writes no WebP, and a photo as a PNG is far past what a launch can carry
  const photo = async () => {
    const c = document.createElement("canvas"); c.width = 4032; c.height = 3024; const x = c.getContext("2d"), g = x.createLinearGradient(0, 0, 4032, 3024);
    g.addColorStop(0, "#d8743a"); g.addColorStop(0.5, "#3f7f55"); g.addColorStop(1, "#24408e"); x.fillStyle = g; x.fillRect(0, 0, 4032, 3024);
    for (let i = 0; i < 4000; i++) { x.fillStyle = "hsla(" + (i * 47) % 360 + ", 70%, " + (20 + (i * 13) % 60) + "%, 0.5)"; x.fillRect((i * 977) % 4032, (i * 613) % 3024, 30 + (i % 70), 20 + (i % 60)); }
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.92)), d = new DataTransfer(), box = document.querySelector("input[type=file]");
    if (!blob || !box) return { said: blob ? "no file box" : "no photo" };
    d.items.add(new File([blob], "IMG_0001.jpg", { type: "image/jpeg" })); box.files = d.files;
    const t0 = performance.now(), webp = document.createElement("canvas").toDataURL("image/webp").startsWith("data:image/webp"); box.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 160; i++) {
      await wait(50);
      const im = document.querySelector('button[aria-label="Change the logo"] img'), al = document.querySelector('main [role="alert"]');
      if (im) { await im.decode().catch(() => {}); return { kb: Math.round(blob.size / 1024), type: im.src.slice(5, im.src.indexOf(";")), px: im.naturalWidth, chars: im.src.length, ms: Math.round(performance.now() - t0), webp }; }
      if (al) return { said: al.innerText, webp };
    }
    return { said: "nothing happened", webp };
  };
  // the site in use, without a wallet: a buy's figure in the trade box, the list of every token, a bridge's figure
  const until = async (f, ms) => { for (const t = performance.now(); performance.now() - t < ms; await wait(40)) { const r = f(); if (r) return r; } return null; };
  const type = (el, text) => { el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, text); el.dispatchEvent(new Event("input", { bubbles: true })); return performance.now(); };
  const shown = (e) => { const r = e && e.getBoundingClientRect(); return !!r && r.width > 0 && r.height > 0; };
  const use = {
    trade: async () => {
      if (!(await until(() => document.querySelector("#trade-amount"), 20_000))) return { said: "no trade box" };
      const dock = document.querySelector("[data-ink-dock] .ink-dock-buy"), up = shown(dock);
      if (up) { dock.click(); await wait(900); } else { document.querySelector("#ink-trade").scrollIntoView({ block: "center" }); await wait(300); }
      const sheet = document.querySelector("#ink-trade").dataset.sheet === "on", el = document.querySelector("#trade-amount"), t = type(el, "0.01");
      const fig = await until(() => { const x = (document.querySelector("[data-trade-summary]") || {}).innerText || ""; return /estimate/i.test(x) ? null : (/\u2248\\s*[\\d.,]+\\s*[KMB]?/.exec(x) || [])[0]; }, 20_000), ms = Math.round(performance.now() - t);
      const go = [...document.querySelectorAll("#ink-trade button")].filter((b) => /btn-(lg|primary|danger)/.test(b.className)).at(-1), r = go && go.getBoundingClientRect();
      return { ok: !!fig && up === sheet && !!r && r.bottom <= innerHeight + 1 && r.top >= 0, said: (up ? sheet ? "the sheet came up" : "NO SHEET" : "the box on the page") + ", 0.01 ETH buys " + (fig || "NOTHING") + " after " + ms + " ms, button '" + (go ? go.innerText.trim() : "none") + "' " + (r && r.bottom <= innerHeight + 1 && r.top >= 0 ? "on the screen" : "OFF THE SCREEN") };
    },
    list: async () => {
      const t = performance.now(), fold = document.querySelector("[data-ink-term-toggle]"); if (shown(fold)) fold.click();
      const n = await until(() => { const k = document.querySelectorAll("[data-ink-term-row]").length; return k >= 50 ? k : 0; }, 40_000), row = document.querySelector("[data-ink-term-row]");
      return { ok: !!n && shown(row), said: (n || document.querySelectorAll("[data-ink-term-row]").length) + " tokens drawn after " + Math.round(performance.now() - t + 3000) + " ms, the first '" + (row ? row.innerText.replace(/\\s+/g, " ").slice(0, 60) : "none") + "'" };
    },
    quote: async () => {
      const el = await until(() => document.querySelector('[data-ink-bridge] input[placeholder="0.0"]'), 20_000); if (!el) return { said: "no amount field" };
      const me = document.querySelector('[data-ink-bridge-who="me"]'); if (me && me.getAttribute("aria-pressed") !== "true") { me.click(); await wait(400); } // (the step before may have left "Several" chosen: the page keeps that for the tab)
      const t = type(document.querySelector('[data-ink-bridge] input[placeholder="0.0"]'), "0.01"), fig = await until(() => (/You receive(?! \\(updating)\\s*([0-9][0-9.,]*\\s*[A-Za-z]+)/.exec(document.querySelector("[data-ink-bridge]").innerText) || [])[1], 30_000);
      return { ok: !!fig, said: "0.01 brings " + (fig || "NOTHING") + " after " + Math.round(performance.now() - t) + " ms" };
    },
  };
  const go = async () => {
    await wait(3000);
    let used = null; if (use[q.get("__do")]) { try { used = await use[q.get("__do")](); } catch (e) { used = { said: "error: " + String(e && e.message || e) }; } }
    let logo = null; if (q.get("__do") === "photo") { try { logo = await photo(); } catch (e) { logo = { said: String(e && e.message || e) }; } }
    const tap = q.get("__tap");
    if (tap) { const el = tap.startsWith("text:") ? [...document.querySelectorAll("a, button")].find((e) => e.textContent.includes(tap.slice(5))) : document.querySelector(tap); if (el) { el.scrollIntoView({ block: "center" }); el.click(); } else errs.push("nothing to tap: " + tap); await wait(1500); }
    const y = Number(q.get("__y")) || 0, end = Math.min(y, document.documentElement.scrollHeight);
    if (y) for (let s = 0; s <= end; s += Math.max(300, end / 12)) { scrollTo(0, s); await wait(120); }
    if (y) scrollTo(0, y);
    await wait(2200);
    let n = 0; const t0 = performance.now(); await new Promise((r) => { const f = () => { n++; performance.now() - t0 < 1500 ? requestAnimationFrame(f) : r(); }; requestAnimationFrame(f); });
    const W = document.documentElement.clientWidth, seen = (e) => { const r = e.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && r.width > 0; };
    const wide = [...document.querySelectorAll("body *")].filter((e) => { const r = e.getBoundingClientRect(); if (r.width < 2 || (r.right <= W + 1 && r.left >= -1) || !seen(e)) return false; const own = e.matches("a[href],button,input") && !e.closest("[data-ink-ticker],[data-ink-trend-row]"); for (let p = e.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p); if ((own ? /auto|scroll/ : /hidden|clip|auto|scroll/).test(o.overflowX)) return false; } return getComputedStyle(e).position !== "fixed" && !e.closest("[aria-hidden]"); }).slice(0, 4).map((e) => e.tagName + "." + String(e.className.baseVal ?? e.className).slice(0, 60));
    const g = document.createElement("canvas").getContext("webgl2"), x = g && g.getExtension("WEBGL_debug_renderer_info"), h = document.querySelector("h1");
    const r = { id, logo, used, apps: document.querySelectorAll("[data-ink-wallet-sheet] a[data-handoff]").length, plug: document.querySelectorAll("[data-ink-wallet-sheet] .lq-wal-get a").length, w: innerWidth, h: innerHeight, dpr: devicePixelRatio, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, y: Math.round(scrollY), fps: Math.round(n / 1.5), took,
      live: [...document.querySelectorAll("[data-ink-scene],[data-ink-sea]")].filter(seen).map((e) => (e.dataset.inkScene || "sea") + ":" + (e.dataset.live || "none")), wide, errs: errs.slice(0, 6), gl: g ? String(g.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : g.RENDERER)) : "none",
      font: h ? getComputedStyle(h).fontFamily.slice(0, 40) : "-", fonts: [...document.fonts].filter((f) => f.status === "loaded").length, ua: navigator.userAgent.replace(/^.*?(CPU[^)]*).*?(Version\\/[0-9.]+).*$/, "$1 $2") };
    await fetch("/__report", { method: "POST", body: JSON.stringify(r) }).catch(() => {});
    for (;;) { const n = await fetch("/__next?id=" + id, { cache: "no-store" }).then((x) => x.json()).catch(() => ({})); if (n.done) return; if (n.url) { location.replace(n.url); return; } await wait(300); }
  };
  document.readyState === "complete" ? go() : addEventListener("load", go);
})();`;

let at = 0, ready = -1, timer = null, bad = 0, good = 0, since = Date.now();
const say = (ok, text) => { ok ? good++ : bad++; console.log(`${ok ? "PASS" : "FAIL"} [${label}] ${text} (${Math.round((Date.now() - since) / 1000)} s)`); since = Date.now(); };
const sim = (...a) => execFileSync("xcrun", ["simctl", ...a], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
// Safari's engine without a Mac: Playwright's WebKit with an iPhone's screen, touch and name. Firefox the same way: as the
// phone (it has no "mobile" switch, so the page is simply that narrow) and as a desk with a mouse
let page = null;
if (udid === "firefox") {
  const { firefox } = createRequire(`${process.cwd()}/`)("playwright");
  const b = await firefox.launch(), desk = label === "firefox-desk";
  const c = await b.newContext(desk ? { viewport: { width: 1280, height: 800 } } : { viewport: { width: 393, height: 780 }, deviceScaleFactor: 2, hasTouch: true, userAgent: `Mozilla/5.0 (Android 15; Mobile; rv:${b.version()}) Gecko/${b.version()} Firefox/${b.version()}` });
  page = await c.newPage();
}
if (udid === "webkit") {
  const { webkit } = createRequire(`${process.cwd()}/`)("playwright");
  const b = await webkit.launch(), pad = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
  const [width, height, deviceScaleFactor] = { "webkit-small": [375, 553, 2], "webkit-tiny": [320, 568, 2], "webkit-tablet": [820, 1106, 2], "webkit-side": [852, 343, 3] }[label] ?? [393, 660, 3];
  const c = await b.newContext({ viewport: { width, height }, deviceScaleFactor, isMobile: true, hasTouch: true, userAgent: label === "webkit-tablet" ? pad : "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1" });
  // (this engine's stand-in writes WebP, real Safari does not: asked for one it answers a PNG. Two of the four screens do as Safari does)
  if (label === "webkit" || label === "webkit-small") await c.addInitScript(() => { const own = HTMLCanvasElement.prototype.toDataURL; HTMLCanvasElement.prototype.toDataURL = function (t, q) { return own.call(this, t === "image/webp" ? "image/png" : t, q); }; });
  if (label === "webkit-tablet") await c.addInitScript(() => Object.defineProperty(Navigator.prototype, "maxTouchPoints", { configurable: true, get: () => 5 })); // (a real iPad has 5; this engine's stand-in has none)
  page = await c.newPage();
}
const open = async (url) => { try { if (page) await page.goto(url, { waitUntil: "commit" }); else sim("openurl", udid, url); } catch (e) { console.log(`NOTE open: ${String(e.message).slice(0, 160)}`); } };
const shoot = async (name) => { const path = `${SHOTS}/${label}-${name}.png`; try { if (page) await page.screenshot({ path }); else sim("io", udid, "screenshot", path); } catch (e) { console.log(`NOTE no picture of ${name}: ${String(e.message).slice(0, 160)}`); } };
const watch = (ms = 90_000) => { clearTimeout(timer); timer = setTimeout(async () => { const s = steps[at]; say(false, `${s.name}: the page never reported`); await shoot(`${s.name}-silent`); advance(true); }, ms); };
function advance(reopen) {
  at++;
  if (at >= steps.length) { ready = at; console.log(`[${label}] ${good} passed, ${bad} failed`); setTimeout(() => process.exit(0), 1500); return; }
  ready = at; watch();
  if (reopen) void open(steps[at].url);
}
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/__report") {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      res.end("ok");
      const r = JSON.parse(b), s = steps[at];
      if (!s || r.id !== s.name) return;
      clearTimeout(timer);
      if (at === 0) console.log(`NOTE [${label}] ${r.ua}, screen ${r.w}x${r.h} at ${r.dpr}x, graphics "${r.gl}", heading font ${r.font}, ${r.fonts} fonts loaded`);
      const errs = r.errs.filter((e) => !/ResizeObserver loop/.test(e));
      if (s.act && s.act !== "photo") say(!!r.used?.ok, `${r.id}: ${r.used?.said ?? "nothing happened"}`);
      if (s.act === "photo") say(!!r.logo && /^image\/(jpeg|webp)$/.test(r.logo.type || "") && r.logo.chars <= 2400 && r.logo.px >= 48 && (r.logo.webp || r.logo.type === "image/jpeg"), `${r.id}: a phone's photo is taken as the logo (${r.logo?.said ? `"${r.logo.said}"` : `${r.logo?.kb} KB -> ${r.logo?.type}, ${r.logo?.px} px, ${r.logo?.chars} characters, ${r.logo?.ms} ms`}; this browser ${r.logo?.webp ? "writes" : "cannot write"} WebP)`);
      if (s.name === "wallet") { const hand = label !== "firefox-desk"; say(hand ? r.apps >= 4 && !r.plug : r.plug >= 4 && !r.apps, `${r.id}: ${hand ? "a phone or tablet without a wallet gets the wallets' apps" : "a computer without a wallet gets the extensions"} (${r.apps} apps, ${r.plug} extensions)`); }
      say(errs.length === 0 && r.docW <= r.w + 1 && r.wide.length === 0 && r.took.empty.length === 0, `${r.id}: ${errs.length ? `errors: ${errs.join(" | ")}` : "no script error"}; ${r.docW <= r.w + 1 && !r.wide.length ? "nothing wider than the screen" : `TOO WIDE ${r.docW} of ${r.w} ${r.wide.join(" ")}`}; pictures ${r.live.join(" ") || "none here"}${r.took.empty.length ? ` EMPTY ${r.took.empty.join(" ")}` : ""}; ${r.fps} frames a second; page ${r.docH} px, at ${r.y}`);
      setTimeout(async () => { await shoot(s.name); advance(false); }, 500);
    });
    return;
  }
  if (u.pathname === "/__next") {
    const i = steps.findIndex((s) => s.name === u.searchParams.get("id"));
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify(ready > i ? (steps[ready] ? { url: steps[ready].url } : { done: true }) : {}));
  }
  const up = http.request({ host: "127.0.0.1", port: UP, path: req.url, method: req.method, headers: { ...req.headers, "accept-encoding": "identity" } }, (r) => {
    const h = { ...r.headers };
    // (Safari turns the site's own files to https even on this machine; the real site is on https anyway)
    if (h["content-security-policy"]) h["content-security-policy"] = h["content-security-policy"].replace(/;?\s*upgrade-insecure-requests/, "");
    if (!/text\/html/.test(h["content-type"] || "")) { res.writeHead(r.statusCode, h); return r.pipe(res); }
    const parts = []; r.on("data", (c) => parts.push(c)); r.on("end", () => {
      delete h["content-length"]; delete h["transfer-encoding"];
      res.writeHead(r.statusCode, h);
      res.end(Buffer.concat(parts).toString("utf8").replace(/<head[^>]*>/, (m) => `${m}<script>${PROBE}</script>`));
    });
  });
  up.on("error", () => { res.statusCode = 502; res.end(); });
  req.pipe(up);
}).listen(PORT, "127.0.0.1", () => { watch(180_000); void open(steps[0].url); });
