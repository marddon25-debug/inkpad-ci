// ZKPad (/zk) drawn for real, without a build: the actual TSX of every ZKPad page and component is compiled in
// memory and rendered by React on the server, in each state a visitor can meet (reading, read, nothing launched,
// tokens listed, not found, wallet connected or not, the chain not served). What is replaced is only the edge of the
// page: the wallet, the network reads and Next's router. Everything else (formatters, chain table, curve model, LP
// wording, the components themselves) is the app's own code.
//
// It answers "does any ZKPad screen throw, print a broken value, or show another site's name". It is not a browser:
// effects, clicks and layout are not exercised here.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const h = React.createElement;
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();

/** What the replaced edges answer; each test sets it before rendering. */
const S = { path: "/zk", account: { address: undefined, isConnected: false }, polls: new Map(), facts: null, price: null, served: true };
const reset = () => Object.assign(S, { path: "/zk", account: { address: undefined, isConnected: false }, polls: new Map(), facts: null, price: null, served: true });

const never = (what) => () => { throw new Error(`${what} must not run while a page is only being drawn`); };
const LOADING = { data: null, error: "", loading: true, stale: false, updatedAt: 0, refresh() {} };
const read = (data) => ({ data, error: "", loading: false, stale: false, updatedAt: 1, refresh() {} });
const failed = (error) => ({ data: null, error, loading: false, stale: false, updatedAt: 0, refresh() {} });

// packages: the router, the wallet
const PKG = {
  "next/link": function Link({ href, prefetch: _p, children, ...rest }) { return h("a", { href: String(href), ...rest }, children); },
  "next/dynamic": () => function Deferred() { return h("div", { "data-deferred": "1" }); },
  "next/navigation": { usePathname: () => S.path },
  "next/image": function Image({ src, alt, width, height, className }) { return h("img", { src: String(src), alt, width, height, className }); },
  wagmi: { useAccount: () => S.account },
  "wagmi/actions": { readContracts: never("A chain read") },
};
// the app's own modules that reach a wallet or the network
const FILE = {
  "lib/wagmi": { wagmiConfig: {} },
  "lib/client/exec": { launchClient: never("A launch"), launchCurveClient: never("A launch"), launchAndBuyClient: never("A launch"), launchCurveAndBuyClient: never("A launch") },
  "lib/client/arcSwap": { explainWriteError: (e) => String(e?.message ?? e) },
  "lib/client/img": { logoFromFile: never("Reading an image") },
  "lib/client/poll": { usePoll: (url) => (url === null ? LOADING : S.polls.get(url) ?? LOADING) },
  "lib/client/useChartRate": { useChartRate: (rate) => rate },
  "lib/client/padCustody": { graduatorLocksForPlatform: never("A chain read") },
  "components/dev/devUi": { useNativeUsd: () => S.price, liveUsd: (p) => (p && p.live && p.usd > 0 ? p.usd : 0) },
  "components/wallet/WalletButton": {
    WalletButton: () => h("button", { type: "button", "data-wallet": "1" }, "Connect"),
    ConnectNetworkButton: ({ label }) => h("button", { type: "button", "data-connect": "1" }, label),
  },
  "components/Medal": { MedalDefs: () => null },
  "components/UpdateWatcher": { UpdateWatcher: () => null },
  // the real modules, with only their answer replaced
  "components/zkpad/useZkPad": (real) => ({ ...real, useZkPadFacts: () => ({ facts: S.facts ?? real.ZK_FACTS_UNREAD, loaded: S.facts !== null }) }),
  "components/zkpad/zkChain": (real) => ({ ...real, zkChain: (...a) => (S.served ? real.zkChain(...a) : null) }),
};
/** Packages a drawn page may load as they are: pure code, no wallet, no network. Anything else is a failure. */
const PURE = new Set(["react", "react/jsx-runtime", "viem", "clsx"]);

const compiled = new Map();
const cache = new Map();
function load(abs) {
  if (cache.has(abs)) return cache.get(abs).exports;
  const mod = { exports: {} };
  cache.set(abs, mod);
  if (abs.endsWith(".json")) { mod.exports = JSON.parse(fs.readFileSync(abs, "utf8")); return mod.exports; }
  if (abs.endsWith(".css")) return mod.exports;
  if (!compiled.has(abs)) compiled.set(abs, ts.transpileModule(fs.readFileSync(abs, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText);
  const rel = path.relative(root, abs);
  const localRequire = (id) => {
    if (Object.hasOwn(PKG, id)) return PKG[id];
    if (id.startsWith("@/") || id.startsWith(".")) {
      const loc = id.startsWith("@/") ? path.join(root, id.slice(2)) : path.resolve(path.dirname(abs), id);
      const key = path.relative(root, loc).replace(/\.(tsx?|json|css)$/, "");
      if (Object.hasOwn(FILE, key) && typeof FILE[key] !== "function") return FILE[key];
      const target = [loc, `${loc}.ts`, `${loc}.tsx`].find(isFile);
      assert.ok(target, `Cannot resolve ${id} from ${rel}`);
      return load(target);
    }
    assert.ok(PURE.has(id), `${rel} loads "${id}": a drawn ZKPad page may not reach a wallet or network package`);
    return require(id);
  };
  vm.runInThisContext(`(function(require,module,exports){\n${compiled.get(abs)}\n})`, { filename: abs })(localRequire, mod, mod.exports);
  const key = rel.replace(/\.(tsx?)$/, "");
  if (typeof FILE[key] === "function") mod.exports = FILE[key](mod.exports);
  return mod.exports;
}
const mod = (rel) => load(path.join(root, rel));

const { ZkDiscover } = mod("components/zkpad/ZkDiscover.tsx");
const { ZkLaunchForm } = mod("components/zkpad/ZkLaunchForm.tsx");
const { ZkTokenPage } = mod("components/zkpad/ZkTokenPage.tsx");
const { ZkPadFactsTable } = mod("components/zkpad/ZkPadFacts.tsx");
const { ZkGate } = mod("components/zkpad/ZkGate.tsx");
const { zkApi } = mod("components/zkpad/zkChain.ts");
const { lpAfterLock, lpLineFor } = mod("lib/lpPolicy.ts");
const Layout = mod("app/(zkpad)/zk/layout.tsx").default;
const Home = mod("app/(zkpad)/zk/page.tsx").default;
const LaunchPage = mod("app/(zkpad)/zk/launch/page.tsx").default;
const DocsPage = mod("app/(zkpad)/zk/docs/page.tsx").default;
const TokenRoute = mod("app/(zkpad)/zk/token/[address]/page.tsx").default;

/** The pad's terms as measured on ZKsync Era mainnet (scripts/zksync-flows-probe.mjs, 2026-12-08). */
const FACTS = {
  tradeFeeBps: 10, tokenFeeBps: 10, creationFee: 0n, minVirtualBase: 410000000000000000n, gradTarget: 8000000000000000000n,
  taxCapBps: 200, launchTaxCapBps: 3000, launchTaxMaxSec: 604800, minLockSec: 7776000,
  lpAfter: lpAfterLock({ mode: "CURVE", v2Graduation: true, padPlatformCustody: false, arcV4: false }),
};
const A1 = "0x1111111111111111111111111111111111111111";
const A2 = "0x2222222222222222222222222222222222222222";
const ME = "0x00000000000000000000000000000000000000A1";
const token = (over = {}) => ({
  address: A1, name: "First Light", symbol: "LIGHT", description: "", creator: ME, mode: "CURVE", graduated: false, pool: "",
  priceBase: 0.000000002, mcapBase: 2, priceUsd: 0, mcapUsd: 0, progressBps: 1234, realBase: 1, curveGradTarget: 8, curveVirtualBase: 2,
  createdAt: 0, spark: [], category: "meme", taxBps: 0, launchTaxBps: 0, launchTaxDurationSec: 0, currentTaxBps: 0, launchTaxLeftSec: 0,
  launchTaxVolumeLeft: 0, lpMode: "lock", sector: "", utilityUrl: "", utilityLive: "none", quote: "0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91",
  quoteSymbol: "WETH", socials: {}, pitch: "", logo: "", lockUnlockTime: 0, vault: "", devHoldsBps: 0, kyc: false, stats: null, hot: null, ...over,
});

const text = (html) => html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
/** Rules every drawn ZKPad screen keeps: its own name only, no broken values, no pictographs, no long dash. */
function clean(html, where) {
  const t = text(html);
  for (const other of ["UniPad", "Pad", "ElysPad", "Launchy", "unipad.club", "0xvault"]) assert.equal(html.includes(other), false, `${where}: shows "${other}"`);
  for (const broken of ["undefined", "NaN", "[object Object]", "Infinity", "null"]) assert.equal(new RegExp(`(^|[^A-Za-z])${broken.replace(/[[\]]/g, "\\$&")}([^A-Za-z]|$)`).test(t), false, `${where}: prints "${broken}" in: ${t.slice(0, 400)}`);
  assert.equal(/\p{Extended_Pictographic}/u.test(t.replace(/[0-9#*]/g, "")), false, `${where}: a pictograph is drawn`);
  assert.equal(/[–—]/.test(t), false, `${where}: a long dash is drawn`);
  return t;
}
/** Draw it, and take React's own complaints as failures (a missing key, a prop the DOM does not know, bad nesting).
 *  One is expected and harmless: ZkpadTheme sets the page colours in a layout effect, which a server render skips. */
function draw(el, where) {
  const said = [];
  const real = console.error;
  console.error = (...a) => { said.push(a.map(String).join(" ")); };
  let html;
  try { html = renderToStaticMarkup(el); } finally { console.error = real; }
  const complaints = said.filter((m) => !m.includes("useLayoutEffect does nothing on the server"));
  assert.deepEqual(complaints.map((m) => m.slice(0, 300)), [], `${where}: React complained while drawing`);
  return { html, text: clean(html, where) };
}
const count = (html, needle) => html.split(needle).length - 1;

test("the shell: ZKPad's own header and footer, 'by STARKPad', the right tab lit, nothing of another site", () => {
  for (const [p, lit] of [["/zk", "Discover"], ["/zk/launch", "Launch"], ["/zk/docs", "Docs"], [`/zk/token/${A1}`, "Discover"]]) {
    reset(); S.path = p;
    const { html, text: t } = draw(h(Layout, null, h("p", null, "PAGE BODY")), `shell at ${p}`);
    assert.match(html, /<header[^>]*data-zk-nav/);
    assert.match(html, /<footer[^>]*data-zk-footer/);
    assert.ok(t.includes("by STARKPad"), "the lineage is on the header");
    assert.ok(t.includes("PAGE BODY"));
    assert.match(html, /<main id="main-content"/);
    assert.equal(count(html, 'aria-current="page"'), 1, `one tab lit at ${p}`);
    assert.match(html, new RegExp(`aria-current="page"[^>]*>${lit}<`), `${lit} lit at ${p}`);
    for (const href of ['href="/zk"', 'href="/zk/launch"', 'href="/zk/docs"']) assert.ok(html.includes(href), href);
    assert.equal(count(html, "data-wallet"), 1, "one wallet button");
    assert.ok(html.includes('href="https://starkpad.fun"'));
    // the colours are set before first paint
    assert.match(html, /<script>[\s\S]*zkpad[\s\S]*<\/script>/);
  }
});

test("Discover: reading, failed, nothing launched, tokens listed", () => {
  reset(); S.facts = FACTS;
  // reading: placeholders, and no row that was not read
  let r = draw(h(Home), "discover reading");
  assert.equal(count(r.html, 'data-zk-card="true"'), 0);
  assert.equal(r.html.includes("data-zk-empty"), false, "an unread list is not called empty");
  for (const tile of ["Launch fee None", "Trade fee on the curve 0.1%", "Curve graduates after 8 ETH", "Liquidity lock 90 days"]) assert.ok(r.text.includes(tile), tile);
  // the pad's terms not read yet: dashes, never a guessed figure
  S.facts = null;
  r = draw(h(Home), "discover, terms unread");
  for (const tile of ["Launch fee -", "Trade fee on the curve -", "Curve graduates after -", "Liquidity lock -"]) assert.ok(r.text.includes(tile), tile);
  // the read failed
  S.facts = FACTS; S.polls.set(zkApi.tokens(), failed("HTTP 502"));
  r = draw(h(Home), "discover failed");
  assert.ok(r.text.includes("Could not read the launches from ZKsync Era. Retrying."));
  assert.equal(r.html.includes("data-zk-empty"), false);
  // nothing launched yet (the pad's state on 2026-12-08)
  S.polls.set(zkApi.tokens(), read({ tokens: [] }));
  r = draw(h(Home), "discover empty");
  assert.ok(r.text.includes("No token has launched on ZKPad yet."));
  assert.ok(r.text.includes("Launch the first token"));
  // two tokens: one on the curve with nothing else read, one graduated with its market read
  S.polls.set(zkApi.tokens(), read({ tokens: [
    token(),
    token({ address: A2, name: "Second", symbol: "TWO", graduated: true, progressBps: 10000, mcapBase: 40, mcapUsd: 120000, priceUsd: 0.00012, currentTaxBps: 100, taxBps: 100, spark: [1, 2, 3],
      stats: { at: 1, source: "pad events", quoteUsd: 3000, quoteSymbol: "WETH", pair: { symbol: "WETH", address: "", logo: "" }, liquidityUsd: 48000, liquidityBase: 16, volume24hUsd: 5300, volume24hBase: 1.76, holders: 42 } }),
  ] }));
  r = draw(h(Home), "discover with tokens");
  assert.equal(count(r.html, 'data-zk-card="true"'), 2);
  assert.ok(r.html.includes(`href="/zk/token/${A1}"`) && r.html.includes(`href="/zk/token/${A2}"`));
  assert.ok(r.text.includes("First Light") && r.text.includes("$ LIGHT".replace(" ", "")));
  assert.ok(r.text.includes("12%"), "the curve's own progress");
  assert.ok(r.text.includes("Graduated") && r.text.includes("Trading on PancakeSwap v2"));
  assert.ok(r.text.includes("Tax 1%"));
  // the first token's market was not read: its volume and holders are dashes, not zeros
  const first = r.html.slice(r.html.indexOf(`href="/zk/token/${A1}"`), r.html.indexOf(`href="/zk/token/${A2}"`));
  assert.match(text(first), /Vol 24h - Holders -/);
  assert.equal(first.includes('data-zk-spark="flat"'), true, "no recorded prices: a flat rule, not a drawn line");
  const second = r.html.slice(r.html.indexOf(`href="/zk/token/${A2}"`));
  assert.match(text(second), /Holders 42/);
  assert.equal(second.includes('data-zk-spark="line"'), true);
  // no platform-wide totals anywhere on the page
  for (const total of ["Launches", "Total volume", "Tokens launched", "2 tokens"]) assert.equal(r.text.includes(total), false, total);
});

test("Launch: the form before and after a wallet connects, with the pad's terms read or not", () => {
  reset(); S.path = "/zk/launch"; S.facts = FACTS;
  let r = draw(h(LaunchPage), "launch, no wallet");
  assert.equal(count(r.html, "data-connect"), 1);
  assert.ok(r.text.includes("Connect a wallet to launch"));
  assert.equal(r.text.includes("Launch on ZKsync Era"), false, "no launch button without a wallet");
  for (const line of ["Network ZKsync Era", "Launch fee None", "Trade fee on the curve 0.1%", "Standard", "Lowest", "Custom", "Opens at 2 ETH", "Graduates after 8 ETH", "Opens at 0.41 ETH", "Graduates after 1.64 ETH"]) assert.ok(r.text.includes(line), line);
  assert.ok(r.text.includes(`${lpLineFor(FACTS.lpAfter)}.`), "the liquidity outcome, as the chain reports it");
  assert.ok(r.text.includes("released to the creator"), "on ZKsync Era the lock pays the creator");
  assert.ok(r.text.includes("Up to 2%") && r.text.includes("Up to 30% at launch") && r.text.includes("1 to 10,080."));
  // an untouched form names no problem, and its summary already shows the numbers (the token is just not named yet)
  assert.equal(count(r.html, 'role="alert"'), 0);
  const summary = (x) => text(x.html.slice(x.html.indexOf('aria-label="Launch summary"')));
  assert.match(summary(r), /Opens at 2 ETH Graduates after 8 ETH Your first buy None You get None Launch fee None Trade fee on the curve 0\.1% Creator tax 0% Anti-snipe Off/);
  // connected: the launch button is there and held until the form is valid
  S.account = { address: ME, isConnected: true };
  r = draw(h(LaunchPage), "launch, wallet connected");
  assert.match(r.html, /<button[^>]*disabled=""[^>]*>Launch on ZKsync Era<\/button>/);
  assert.ok(r.text.includes("Launching from 0x0000"));
  // a live ETH price adds dollars; without one there is no dollar figure at all
  assert.equal(/\$\d/.test(r.text), false, "no dollar figure without a live price");
  S.price = { usd: 3000, live: true };
  r = draw(h(LaunchPage), "launch, live price");
  assert.match(r.text, /Opens at 2 ETH \(\$6(\.0+)?K\)/i);
  S.price = { usd: 3000, live: false };
  assert.equal(/\$\d/.test(draw(h(LaunchPage), "launch, stale price").text), false, "a stale price draws no dollars");
  // the pad's terms not read: the measured limits still gate the form, the fees are dashes
  S.price = null; S.facts = null;
  r = draw(h(LaunchPage), "launch, terms unread");
  for (const line of ["Launch fee -", "Trade fee on the curve -", "Opens at 0.41 ETH", "Liquidity is locked for 90 days at graduation."]) assert.ok(r.text.includes(line), line);
  assert.match(summary(r), /Opens at 2 ETH Graduates after 8 ETH/, "the form's own numbers do not wait for the chain");
});

test("Token page: a bad address, reading, not launched here, a curve token, a graduated one", async () => {
  const page = async (address) => h(await TokenRoute({ params: Promise.resolve({ address }) }).then((el) => () => el));
  reset(); S.path = "/zk/token/x";
  let r = draw(await page("not-an-address"), "token, bad address");
  assert.ok(r.text.includes("That is not a token address."));
  // reading
  r = draw(await page(A1), "token reading");
  assert.match(r.html, /aria-busy="true"/);
  assert.equal(r.html.includes("data-zk-token"), false);
  // the feed says the pad never launched it
  S.polls.set(zkApi.token(A1), failed("not found"));
  r = draw(await page(A1), "token not found");
  assert.ok(r.text.includes("This token was not launched on ZKPad."));
  // any other failure: still reading, said plainly
  S.polls.set(zkApi.token(A1), failed("HTTP 502"));
  r = draw(await page(A1), "token read failed");
  assert.ok(r.text.includes("Could not read this token from ZKsync Era just now. Retrying."));

  // a curve token whose market and trades were not read yet: every unread figure is a dash
  S.polls.set(zkApi.token(A1), read({ token: token({ description: "A first launch.", socials: { website: "https://example.org", twitter: "javascript:alert(1)" } }) }));
  r = draw(await page(A1), "token on the curve, market unread");
  assert.ok(r.html.includes(`data-zk-token="${A1}"`));
  assert.ok(r.text.includes("First Light") && r.text.includes("$LIGHT") && r.text.includes("Curve"));
  for (const fig of ["Liquidity -", "Volume 24h -", "Holders -", "Trades -"]) assert.ok(r.text.includes(fig), fig);
  assert.ok(r.text.includes("Locked for 90 days when the curve graduates"));
  assert.ok(r.text.includes("Creator tax 0%"));
  assert.ok(r.text.includes("Launched -"), "an unread launch time is a dash, not 1970");
  assert.ok(r.text.includes("A first launch.") && r.text.includes("Written by the token's creator. ZKPad does not check it."));
  // only an http(s) link the creator wrote is drawn
  assert.ok(r.html.includes('href="https://example.org"'));
  assert.equal(r.html.includes("javascript:"), false);
  assert.equal(count(r.html, "data-deferred"), 2, "the chart and the trade box are on the page");

  // trades: only the landed ones are listed
  const tx = (n) => `0x${String(n).repeat(64)}`;
  S.polls.set(zkApi.trades(A1), read({ total: 2, trades: [
    { time: 1765000000, side: "buy", priceBase: 0.000000002, baseAmount: 0.5, tokenAmount: 250000000, trader: ME, txHash: tx(1), venue: "curve" },
    { time: 1765000100, side: "sell", priceBase: 0.000000002, baseAmount: 0.1, tokenAmount: 50000000, trader: ME, txHash: tx(2), venue: "curve" },
    { time: 1765000200, side: "buy", priceBase: 0.000000002, baseAmount: 9, tokenAmount: 4500000000, trader: ME, txHash: tx(3), venue: "curve", pending: true },
  ] }));
  r = draw(await page(A1), "token with trades");
  assert.equal(count(r.html, "<tr class=\"border-t"), 2, "two landed trades, the pending one is not a row");
  assert.equal(r.html.includes(tx(3)), false, "a trade that has not landed is not shown");
  assert.ok(r.text.includes("2 landed") && r.text.includes("Trades 2"));
  assert.ok(r.text.includes("0.5 WETH"), "without a USD reference a trade's value is in the unit it was read in");
  S.polls.set(zkApi.trades(A1), read({ total: 0, trades: [] }));
  assert.ok(draw(await page(A1), "token, no trades").text.includes("No trade has landed yet."));

  // a graduated token with its market read
  S.polls.set(zkApi.token(A1), read({ token: token({ graduated: true, progressBps: 10000, pool: A2, priceBase: 0.00000004, mcapBase: 40, lockUnlockTime: 1772776000, createdAt: 1765000000 }) }));
  S.polls.set(zkApi.market(A1), read({ market: { priceBase: 0.00000004, priceUsd: 0.00012, quoteUsd: 3000, quoteSymbol: "WETH", mcapUsd: 120000, liquidityUsd: 48000, liquidityBase: 16, mcapBase: 40,
    volume24hBase: 1.76, holders: 42, avgHolderAgeDays: 0, youngHolderPct: 0, topHolderPct: 0, volume24hUsd: 5300, txns24h: 3, buys24h: 2, sells24h: 1, priceChange24hPct: 0 } }));
  r = draw(await page(A1), "token graduated");
  assert.ok(r.text.includes("Graduated") && r.text.includes("Trading on PancakeSwap v2."));
  assert.ok(r.text.includes("Holders 42"));
  assert.match(r.text, /Market cap \$120(\.0+)?K/i);
  assert.equal(r.text.includes("Launched -"), false);
});

test("Docs: the pad's terms from the chain (or dashes), and the seven contracts", () => {
  reset(); S.path = "/zk/docs"; S.facts = FACTS;
  let r = draw(h(DocsPage), "docs");
  for (const row of ["Launch fee None", "Trade fee on the curve 0.1%", "Platform fee in the token, after graduation 0.1%", "Standard curve graduates after 8 ETH", "Lowest starting liquidity 0.41 ETH",
    "Creator tax, at most 2%", "Anti-snipe tax, at most 30% for up to 7 days", "Shortest liquidity lock 90 days", `Liquidity after graduation ${lpLineFor(FACTS.lpAfter)}`]) assert.ok(r.text.includes(row), row);
  assert.ok(count(r.html, 'href="https://explorer.zksync.io/address/0x') >= 7, "the contracts link to the explorer");
  assert.ok(r.html.includes("0x88d51231356B060B0B6Ae2450fef3f43fEa7A3d0"), "the pad itself");
  S.facts = null;
  r = draw(h(ZkPadFactsTable), "docs table, unread");
  assert.equal(count(r.html, ">-</dd>"), 9, "every unread term is a dash");
});

test("the chain not served by this build: every page says so and offers nothing", async () => {
  reset(); S.served = false; S.account = { address: ME, isConnected: true }; S.facts = FACTS;
  S.polls.set(zkApi.tokens(), read({ tokens: [token()] }));
  S.polls.set(zkApi.token(A1), read({ token: token() }));
  const tokenEl = await TokenRoute({ params: Promise.resolve({ address: A1 }) });
  for (const [where, el] of [["home", h(Home)], ["launch", h(LaunchPage)], ["token", h(() => tokenEl)]]) {
    const r = draw(el, `${where}, not served`);
    assert.ok(r.html.includes("data-zk-off"), where);
    assert.ok(r.text.includes("ZKPad is not switched on in this build."), where);
    for (const act of ["data-zk-card", "data-zk-launch", "data-zk-token", "data-deferred", "data-connect", "Launch on ZKsync Era"]) assert.equal(r.html.includes(act), false, `${where}: ${act}`);
  }
  // the shell still draws (its own header and footer), with no chain behind it
  const shell = draw(h(Layout, null, h(ZkGate, null, h("p", null, "BODY"))), "shell, not served");
  assert.ok(shell.html.includes("data-zk-nav") && shell.html.includes("data-zk-off"));
  assert.equal(shell.text.includes("BODY"), false);
  // and each component on its own draws nothing rather than acting on another chain
  assert.equal(draw(h(ZkLaunchForm), "form alone, not served").html, "");
  assert.equal(draw(h(ZkTokenPage, { address: A1 }), "token alone, not served").html, "");
  const alone = draw(h(ZkDiscover), "discover alone, not served");
  assert.equal(alone.html.includes('data-zk-card="true"'), false, "no list is read for a chain that is not served");
});
