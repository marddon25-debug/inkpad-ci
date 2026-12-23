// INK's own build (it serves Ink and nothing else): which address leads where, which API routes are open at all, who gets
// a token page as it reads at that moment, and what a browser may keep for good (next.config.js). The rules are loaded and
// matched by Next's own code; ci/inkpad-e2e.mjs asks the built site some of the same.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const loadRules = require("next/dist/lib/load-custom-routes.js").default;
const { buildCustomRoute } = require("next/dist/server/lib/router-utils/filesystem.js");
const { matchHas, prepareDestination } = require("next/dist/shared/lib/router/utils/prepare-destination.js");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INK = { NEXT_PUBLIC_CHAINS: "ink-mainnet", NEXT_PUBLIC_INKPAD_HOSTS: "inklauncher.fun,www.inklauncher.fun", NEXT_PUBLIC_BASE_PATH: "/launchpad" };
const A = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4";

async function site(env) {
  const keep = {};
  for (const [k, v] of Object.entries(env)) { keep[k] = process.env[k]; process.env[k] = v; }
  const id = require.resolve("../next.config.js");
  delete require.cache[id];
  let r;
  try { r = await loadRules(require(id)); } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  const made = (type, l) => l.map((x) => buildCustomRoute(type, x, "/launchpad", false));
  const redirects = made("redirect", r.redirects.filter((x) => !x.internal)), headers = made("header", r.headers);
  const [before, after, fallback] = ["beforeFiles", "afterFiles", "fallback"].map((k) => made("rewrite", r.rewrites[k]));
  const hit = (rule, url, ua) => {
    let p = rule.match(url.pathname);
    if (p && (rule.has || rule.missing)) { const h = matchHas({ headers: { host: url.host, "user-agent": ua } }, Object.fromEntries(url.searchParams), rule.has, rule.missing); p = h ? { ...p, ...h } : false; }
    return p;
  };
  const first = (list, to, ua) => {
    const url = new URL(to, "https://inklauncher.fun");
    for (const rule of list) { const p = hit(rule, url, ua); if (p) return prepareDestination({ appendParamsToQuery: false, destination: rule.destination, params: p, query: {} }).newUrl.split("?")[0]; }
    return null;
  };
  return {
    redirects, before,
    sentTo: (to) => first(redirects, to, "Mozilla/5.0"),
    servedAs: (to, ua = "Mozilla/5.0") => first(before, to, ua),
    afterFiles: (to) => first(after, to, "Mozilla/5.0"),
    whenNothingIsThere: (to) => first(fallback, to, "Mozilla/5.0"),
    header: (to, name) => { const url = new URL(to, "https://inklauncher.fun"); return headers.filter((h) => hit(h, url, "Mozilla/5.0")).flatMap((h) => h.headers).filter((h) => h.key.toLowerCase() === name).map((h) => h.value); },
  };
}
const ink = await site(INK);

test("whatever is typed after inklauncher.fun leads somewhere on INK Launcher", () => {
  const at = ink.sentTo;
  assert.equal(at("/"), "/launchpad/ink");
  for (const p of ["launch", "terminal", "bridge", "tools", "docs", "portfolio", "bundle", "airdrop"]) assert.equal(at(`/${p}`), `/launchpad/ink/${p}`);
  assert.equal(at("/ink"), "/launchpad/ink");
  assert.equal(at("/ink/portfolio"), "/launchpad/ink/portfolio");
  assert.equal(at(`/ink/token/${A}`), `/launchpad/ink/token/${A}`);
  assert.equal(at(`/token/${A}`), `/launchpad/ink/token/${A}`);
  assert.equal(at(`/${A}`), `/launchpad/ink/token/${A}`);
  for (const p of ["/nope", "/some/old/link", "/launchpadx"]) assert.equal(at(p), "/launchpad/ink", p);
  // files at the root are the root files' business; the platform's own paths and everything INK really has stay as they are
  for (const p of ["/nope.png", "/_vercel/insights/script.js", "/_next/static/a.js", "/launchpad/ink", "/launchpad/ink/launch", `/launchpad/ink/token/${A}`, "/launchpad/api/tokens"]) assert.equal(at(p), null, p);
});

test("no page of the shared app has an address on INK's build, with or without a dot in it, and no file is lost to that rule", () => {
  const under = (dir, found, at = "") => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? under(path.join(dir, e.name), found, found(at, e.name)) : [[at, e.name]])).filter(([a]) => a !== null);
  // app/: a folder in brackets is no part of the address, one in square brackets takes anything ("a.b" here)
  const files = under(path.join(ROOT, "app"), (at, d) => (at === null || (at === "" && (d === "api" || d === "(inkpad)")) ? null : /^\(/.test(d) ? at : `${at}/${/^\[/.test(d) ? "a.b" : d}`));
  const pages = [...new Set(files.filter(([, f]) => /^(page|route)\.[jt]sx?$/.test(f)).map(([a]) => a))];
  assert.ok(pages.length > 60 && pages.filter((p) => p.includes("a.b")).length >= 10, `${pages.length} pages of the shared app were found`);
  const own = /\.(txt|xml|json|webmanifest)$/; // (a file that a route writes: robots, the sitemap, the texts for AI readers)
  const open = pages.filter((p) => !own.test(p)).filter((p) => !/^\/launchpad\/ink(\/|$)/.test(ink.sentTo(`/launchpad${p}`) ?? ""));
  assert.deepEqual(open, [], "these addresses open a page of the shared app");
  for (const p of ["u/vitalik.eth", `token/${A}/a.b`, "starknet/icon-1a2b3c.svg", "u/a.b/c"]) assert.equal(ink.sentTo(`/launchpad/${p}`), "/launchpad/ink", p);
  const kept = under(path.join(ROOT, "public"), (at, d) => `${at}/${d}`).map(([a, f]) => `${a}/${f}`);
  assert.ok(kept.length > 40, `${kept.length} files in public/`);
  assert.deepEqual(kept.filter((f) => ink.sentTo(`/launchpad${f}`) !== null), [], "these files are sent away");
  for (const p of ["robots.txt", "sitemap.xml", "llms.txt", "icon.svg", "ink.rsc", "ink/launch.rsc", `ink/token/${A}.rsc`, "ink.segments/_tree.segment.rsc", "api/a.b", "api/logo/a.png", "_next/static/chunks/a.b.js", "_next/image"]) assert.equal(ink.sentTo(`/launchpad/${p}`), null, p);
});

test("an address without a page is INK Launcher's own \"not found\"", () => {
  assert.equal(ink.whenNothingIsThere("/launchpad/ink/nope"), "/launchpad/ink/lost");
  assert.equal(ink.whenNothingIsThere("/launchpad/nope.png"), "/launchpad/ink/lost");
  for (const p of ["/launchpad/api/nope", "/launchpad/_next/static/gone.js"]) assert.equal(ink.whenNothingIsThere(p), null, p);
  for (const p of ["hello", "0x123", `${A}0`, "0xZZa9165A216545191aE86cAaA7eB2fD9E51A3CA4"]) assert.equal(ink.servedAs(`/launchpad/ink/token/${p}`), "/launchpad/ink/lost", p);
  assert.equal(ink.servedAs(`/launchpad/ink/token/${A}/card.png`), null);
});

test("a link's preview reads the token at that moment; people get the kept page", () => {
  const as = (ua) => ink.servedAs(`/launchpad/ink/token/${A}`, ua);
  for (const ua of ["Twitterbot/1.0", "TelegramBot (like TwitterBot)", "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", "WhatsApp/2.23.20.0", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0", "curl/8.7.1"]) assert.equal(as(ua), `/launchpad/ink/token/${A}/preview`, ua);
  for (const ua of ["Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1", "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 14; SM-S921B Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36 Telegram-Android/11.4.2 (Samsung SM-S921B; Android 14; SDK 34; HIGH)",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22F76 Twitter for iPhone/10.98", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WebView MetaMaskMobile",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"]) assert.equal(as(ua), null, ua);
});

test("INK's pictures are kept for good under the address that names their content, and only there", () => {
  const cache = (p) => ink.header(p, "cache-control");
  assert.deepEqual(cache("/launchpad/ink-icons/rocket.avif?v=1a2b3c4d"), ["public, max-age=31536000, immutable"]);
  assert.deepEqual(cache("/launchpad/ink-stills/hero.webp?v=1a2b3c4d"), ["public, max-age=31536000, immutable"]);
  assert.deepEqual(cache("/launchpad/ink-icons/rocket.avif"), []);
});

test("the text for AI readers is INK's own, and no other project is served on INK's domain", () => {
  assert.equal(ink.servedAs("/launchpad/llms.txt"), "/launchpad/ink/llms.txt");
  assert.equal(ink.servedAs("/launchpad/llms-full.txt"), "/launchpad/ink/llms.txt");
  for (const p of ["/guard", "/guard/x"]) { assert.equal(ink.afterFiles(p), null, p); assert.equal(ink.servedAs(p), null, p); }
});

// ── the API: what INK's pages use is open, the other sites' routes are not ───────────────────────
const open = (name) => ink.servedAs(`/launchpad/api/${name}`) === null;
/** Named somewhere in the shared parts INK's pages are made of, and never asked for there. */
const NOT_INKS = {
  referral: "switched off (a build that has referrals opens it)", "elysium/rpc": "Elysium's node: not one of INK's networks",
  account: "another site's accounts", "account/follow": "another site's accounts", "account/session": "another site's accounts", "viewer-role": "another site's accounts",
  "dev-wallets": "Starknet's desk", "pad/exempt": "another site's launch form", "pairing/price": "stocks", "live/conditions": "resting orders (a build that has them opens it)",
  "starknet/balances": "Starknet's desk", "starknet/route": "Starknet's desk", "starknet/rpc": "Starknet's desk", "starknet/tx": "Starknet's desk",
  "ai/chat": "another site's trading chat", "arc/contracts": "Arc's Bundler", "arc/simulate": "Arc's Bundler", callouts: "another site's posts",
  "elysium/market": "Elysium's desk", "elysium/market/img": "Elysium's desk", "elysium/market/token": "Elysium's desk", "elysium/market/trades": "Elysium's desk",
  "live/orders": "limit orders (none on Ink)", "live/stream": "Arc's pools", "live/stream/ticket": "Arc's pools",
  "mirror/fast-voucher": "stocks", "mirror/route-buy": "stocks", "mirror/route-deliver": "stocks", "mirror/route-sell": "stocks", "mirror/route-sell-quote": "stocks", "stock-logo": "stocks",
  pnl: "another site's accounts", push: "another site's accounts",
  "starknet/creator-fees": "Starknet's desk", "starknet/curve": "Starknet's desk", "starknet/prices/stream": "Starknet's desk", "starknet/referral": "Starknet's desk", "starknet/rewards": "Starknet's desk",
  "starknet/swap/batch": "Starknet's desk", "starknet/swap/pool-quotes": "Starknet's desk", "starknet/token-check": "Starknet's desk",
  terminal: "tokens that were not launched here: it knows nothing of them on Ink", ton: "TON's desk", trade: "the test networks' trade without a wallet", "twap/onchain": "another chain's timed orders", stream: "Elysium's relay", v1: "a route finder's address", "v1/routes": "a route finder's address", v2: "a price site's address", "v2/jsonRPC": "TON's address", v3: "TON's address",
};
function named() {
  const ends = ["", ".tsx", ".ts", ".mjs", ".js", "/index.ts", "/index.tsx"], file = (p) => existsSync(p) && statSync(p).isFile();
  const find = (from, s) => { const b = s.startsWith("@/") ? path.join(ROOT, s.slice(2)) : s.startsWith(".") ? path.resolve(path.dirname(from), s) : null; return b && ends.map((e) => b + e).find(file); };
  const under = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? under(path.join(d, e.name)) : [path.join(d, e.name)]));
  const queue = [...under(path.join(ROOT, "app/(inkpad)")).filter((f) => /\.tsx?$/.test(f)), path.join(ROOT, "app/layout.tsx")], seen = new Set(), api = new Map();
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const text = readFileSync(f, "utf8");
    for (const m of text.replace(/^\s*import\s+type\s[^;]*?from\s*["'][^"']+["'];?/gm, "").matchAll(/(?:from\s*|import\s*\(\s*|import\s+|require\(\s*)["']([^"'\n]+)["']/g)) { const to = find(f, m[1]); if (to && !to.endsWith(".json")) queue.push(to); }
    if (f.includes("/lib/server/")) continue;
    for (const m of text.matchAll(/\/api\/([a-zA-Z0-9_\-/]+)/g)) {
      if (/^\s*(\/\/|\*|\/\*)/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index))) continue; // a remark
      const name = m[1].replace(/\/$/, "");
      if (!api.has(name)) api.set(name, path.relative(ROOT, f));
    }
  }
  return { api, files: seen.size, all: [...seen].map((f) => path.relative(ROOT, f)) };
}

test("every API route INK's pages name is open, or known not to be INK's", () => {
  const { api, files } = named();
  assert.ok(files > 300 && api.size > 40, `${files} files, ${api.size} routes`);
  const lost = [...api].filter(([name]) => !open(name) && !(name in NOT_INKS));
  assert.deepEqual(lost, [], "closed, and nobody said why");
  assert.deepEqual(Object.keys(NOT_INKS).filter((n) => open(n) || !api.has(n)), [], "on the list for nothing");
  assert.deepEqual(opened().filter((n) => !api.has(n)), [], "open, and no page of INK asks for it");
});

test("nobody is asked for a private key: no page of INK can reach the code that takes one", () => {
  const { all } = named(), found = all.filter((f) => /^(components\/(MultiBridge|BulkBridge|UnifiedBridge|BridgeTabs)\.tsx|lib\/client\/multiBridge\.ts)$/.test(f));
  assert.deepEqual(found, []);
});

test("under an X or a Telegram sign a token's page leads to X or to Telegram, whoever wrote the link", async () => {
  const { inkLinkOk } = await import("../lib/inkpad/links.ts");
  for (const [kind, url] of [["twitter", "https://x.com/drop"], ["twitter", "https://www.twitter.com/drop"], ["telegram", "https://t.me/drop"], ["website", "https://drop.example/a?b=1"]]) assert.equal(inkLinkOk(kind, url), true, url);
  for (const [kind, url] of [["twitter", "https://x.com.drop.example/x"], ["twitter", "https://x.com@drop.example/"], ["twitter", "https://drop.example/x.com"], ["telegram", "https://t.me:8443/drop"], ["telegram", "https://x.com/drop"], ["website", "javascript:alert(1)"], ["website", "https://localhost/"]]) assert.equal(inkLinkOk(kind, url), false, url);
  const dir = path.join(ROOT, "components/inkpad"), pages = readdirSync(dir).filter((f) => /aria-label=\{linkName\[/.test(statSync(path.join(dir, f)).isFile() ? readFileSync(path.join(dir, f), "utf8") : ""));
  assert.deepEqual(pages.sort(), ["InkAnyToken.tsx", "InkTokenPage.tsx"]);
  for (const f of pages) assert.match(readFileSync(path.join(dir, f), "utf8"), /inkLinkOk\(l(\[0\]|\.k), l(\[1\]|\.url)\)/, f);
});

test("the other sites' routes are a plain 404; a name that only begins like an open one is closed too", () => {
  for (const n of ["og/token/0x1", "board", "stocks/list", "admin", "owner/stats", "tokenlist", "token-info", "tokens-all", "bridgex", "starknet/swap/quote", "arc", "verify", "x",
    // what lies below an open name (a status page of the other sites, their keepers' own addresses)
    "health/sources", "cctp/sweep", "referral", "elysium/rpc", "elysium/fastexit", "elysium/exit-delay", "sui/bridge", "elysium/fastexit/tick", "elysium/fastexit/reserve", "live/conditions/tick", "account/session", "inkx"]) assert.equal(ink.servedAs(`/launchpad/api/${n}`), "/launchpad/api/closed", n);
  for (const n of ["token/0x1", "token/0x1/trades", "ink-token/0x1/logo", "ink-board", "bridge", "wallet", "tokens", "health", "logo", "account-value"]) assert.ok(open(n), n);
  assert.ok(existsSync(path.join(ROOT, "app/api/[...missing]/route.ts")), "answers for /api/closed");
  assert.ok(!existsSync(path.join(ROOT, "app/api/closed")));
});

test("the trade store of the other sites cannot be started on INK's server, whatever host a caller names", () => {
  // (INK's trades have one source, the pad's history: instrumentation.ts, lib/server/read.ts getTrades)
  for (const host of ["inklauncher.fun", "www.inklauncher.fun", "inklauncher-site.vercel.app", "127.0.0.1:8080"]) assert.equal(ink.servedAs(`http://${host}/launchpad/api/trade-index`), "/launchpad/api/closed", host);
});

/** The whole names the rule leaves open. */
const opened = () => ink.before.find((r) => r.destination === "/launchpad/api/closed").source.match(/\(\?!\(\?:([^)]+)\)\$/)[1].split("|");
test("every open route exists", () => {
  const names = opened();
  assert.ok(names.length > 10);
  for (const n of names) assert.ok(existsSync(path.join(ROOT, "app/api", n, "route.ts")), n);
});

test("a build that serves other chains keeps its own rules", async () => {
  const other = await site({ ...INK, NEXT_PUBLIC_CHAINS: "arc-mainnet,ink-mainnet", NEXT_PUBLIC_INKPAD_HOSTS: "" });
  for (const p of ["/launchpad/api/board", "/launchpad/ink/token/hello", `/launchpad/ink/token/${A}`]) assert.equal(other.servedAs(p, "Twitterbot/1.0"), null, p);
  assert.equal(other.whenNothingIsThere("/launchpad/ink/nope"), null);
  for (const p of ["/portfolio", "/nope", `/${A}`]) assert.equal(other.sentTo(p), null, p);
  assert.ok(other.afterFiles("/guard"));
});
