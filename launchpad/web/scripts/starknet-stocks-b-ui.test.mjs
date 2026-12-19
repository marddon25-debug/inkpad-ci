// STARKPad Stocks tab + "1:1 backed" page, route B (components/starknet/stocks/**, lib/client/stocksApi.ts,
// lib/client/stocksVerify.ts, app/(site)/starknet/stocks/**): the gate keeps today's behaviour while off, the quote
// prints every fee line of the design's §10 plus the minimum and the time, the timeline has plain words for every §11.3
// state (refund and rescue states say what the user can do; a result shows only with its receipt), the backing ratio
// math (unknown = "-"), the rescue check refuses any call it didn't build, and the new files carry no other brand,
// no emoji and no dashes.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c); // (the phase A test imports the server's access guard)
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.NEXT_PUBLIC_STARKNET_STOCKS_B;

const G = await import("../components/starknet/stocks/gate.ts");
const F = await import("../components/starknet/stocks/flag.ts");
const Q = await import("../components/starknet/stocks/quoteLines.ts");
const T = await import("../components/starknet/stocks/timeline.ts");
const K = await import("../components/starknet/stocks/backing.ts");
const API = await import("../lib/client/stocksApi.ts");
const V = await import("../lib/client/stocksVerify.ts");
const B = await import("../lib/starknet/stockRouteB.ts");
const { cairoBytes } = await import("../lib/multichain/starknetRelay.ts");
const { u256 } = await import("../lib/starknet/encode.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SHIPPED = JSON.parse(read("lib/starknet/stockRouteB.json"));

const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
const STOCK = { token: NVDA, router: "0x1111111111111111111111111111111111111111", sToken: "0x0abc", name: "S-NVIDIA", symbol: "S-NVDA", decimals: 18 };
const FULL = {
  ...SHIPPED,
  route: "0x00000000000000000000000000000000000000fa", buyImpl: "0x00000000000000000000000000000000000000b1", sellImpl: "0x00000000000000000000000000000000000000b2",
  homeImpl: "0x00000000000000000000000000000000000000b3", ism: "0x00000000000000000000000000000000000015a0", lsDepository: "0xE226E4825CB215aBaFAd98fdd400583eAb6a594f",
  usdg: { router: "0x2222222222222222222222222222222222222222", sToken: "0x0bbb" }, zeroFeeHook: "0x0def", stocks: { NVDA: STOCK },
};

// ───────────────────────────── the gate ─────────────────────────────

test("gate: off by default, off with today's empty json, on only with the flag \"1\" AND a filled config", () => {
  assert.equal(G.STOCKS_B_ON, false, "no flag in this environment");
  assert.equal(F.STOCKS_B_ON, false);
  assert.equal(G.stocksBConfig(), null);
  assert.deepEqual(G.stocksBGate(undefined, FULL), { on: false, why: ["flag"] });
  for (const flag of ["", "0", "true", "yes", "2"]) assert.equal(G.stocksBGate(flag, FULL).on, false, `flag ${JSON.stringify(flag)}`);
  // since 2026-12-14 (phase A) the shipped json is the deployed route: the build flag alone keeps everything dark
  assert.deepEqual(G.stocksBGate(undefined, SHIPPED), { on: false, why: ["flag"] }, "the deployed json without the flag: off");
  assert.equal(F.stocksBShown(undefined, SHIPPED), false);
  assert.equal(G.stocksBGate("1", SHIPPED).on, true, "the shipped json is complete: the flag is the one switch");
  assert.ok(G.stocksBGate("1", { ...SHIPPED, route: null }).why.includes("route"));
  const on = G.stocksBGate("1", FULL);
  assert.equal(on.on, true);
  assert.deepEqual(G.sStocks(on.config).map((s) => [s.ticker, s.symbol, s.decimals]), [["NVDA", "S-NVDA", 18]]);
  assert.equal(G.stocksBGate(" 1 ", FULL).on, true);
});

test("gate: the light flag the /starknet page reads agrees with the full gate on every fixture", () => {
  const drop = (path) => {
    const j = structuredClone(FULL);
    const [a, b] = path.split(".");
    if (b) j[a] = { ...j[a], [b]: null }; else j[a] = null;
    return j;
  };
  const fixtures = [SHIPPED, FULL, {}, null, { ...FULL, stocks: {} }, { ...FULL, feeBps: 101 }, { ...FULL, feeBps: 100 }, { ...FULL, keeperFee: { buy: "x", sell: "1" } },
    { ...FULL, stocks: { NVDA: STOCK, BAD: { ...STOCK, sToken: "0x0" } } }, { ...FULL, zeroFeeHook: `0x${"f".repeat(64)}` }, { ...FULL, venues: { kyber: "1" } },
    { ...FULL, lsDepository: "0x000000000000000000000000000000000000dE90" }, { ...FULL, lsDepository: FULL.lsDepository.toLowerCase() },
    ...["route", "buyImpl", "sellImpl", "homeImpl", "ism", "lsDepository", "zeroFeeHook", "usdg.router", "usdg.sToken"].map(drop)];
  for (const [i, j] of fixtures.entries()) for (const flag of [undefined, "1", "0"]) {
    assert.equal(F.stocksBShown(flag, j), G.stocksBGate(flag, j).on, `fixture ${i}, flag ${flag}`);
  }
});

test("gate off keeps today's answers: Stocks stays Soon in the tab row, the routes serve STARKPad's home on its hosts and 404 elsewhere", () => {
  assert.equal(G.gateOffAction("starkpad.fun"), "home");
  assert.equal(G.gateOffAction("www.starkpad.fun"), "home");
  assert.equal(G.gateOffAction("starkpad.unipad.club"), "home");
  for (const h of ["0xvault.dev", "localhost", "", null]) assert.equal(G.gateOffAction(h), "notFound", String(h));
  const hdr = (m) => ({ get: (k) => m[k] ?? null });
  assert.equal(G.requestHost(hdr({ "x-forwarded-host": "StarkPad.fun:443, edge", host: "internal:3990" })), "starkpad.fun");
  assert.equal(G.requestHost(hdr({ host: "localhost:3100" })), "localhost");

  const pg = read("app/(site)/starknet/page.tsx");
  assert.match(pg, /\{ key: "stocks", label: "Stocks", wide: true, soon: true \}/, "Soon in the static table; opened per host at render");
  assert.match(pg, /^import \{ stocksBHereNow, useStocksBHere \} from "@\/components\/starknet\/stocks\/here";$/m, "the page reads the light flag, not the route's code");
  assert.match(pg, /^const StocksBTab = dynamic\(\(\) => import\("@\/components\/starknet\/stocks\/StocksB"\).*loading: \(\) => <TabSkeleton h="h-\[\d+px\]" \/>/m);
  const flagImports = read("components/starknet/stocks/flag.ts").split("\n").filter((l) => l.startsWith("import "));
  assert.deepEqual(flagImports, ['import CONFIG_JSON from "@/lib/starknet/stockRouteB.json";', 'import { isVirtualHost } from "@/lib/starknet/virtualHost";'], "the light flag imports only the json and the host list");

  for (const [f, home, cond] of [["app/(site)/starknet/stocks/page.tsx", '"../page"', "!STOCKS_B_ON || !stocksBHost(host)"], ["app/(site)/starknet/stocks/backed/page.tsx", '"../../page"', "!STOCKS_B_ON || !config || !stocksBHost(host)"]]) {
    // (the owner-preview branch of phase A is pinned by its own test below; without it the off branch is as before)
    const s = read(f).replace(/\n    \/\/ owner preview \(phase A\)[\s\S]*?<\/StocksBOwnerPreview>;\n    \}/, "");
    assert.match(s, /export const dynamic = "force-dynamic";/, f);
    assert.ok(s.includes(`const host = requestHost(await headers());\n  if (${cond}) {\n    if (gateOffAction(host) === "home") return <StarknetHome />;\n    notFound();\n  }`), `${f}: off, or not starkpad.fun = home or 404`);
    assert.ok(s.includes(`import StarknetHome from ${home};`), f);
    assert.match(s, /if \(!STOCKS_B_ON \|\| !stocksBHost\(requestHost\(await headers\(\)\)\)\) return \{\};/, `${f}: no metadata while off or off-host`);
  }
  // /launchpad/stocks keeps its redirect to /starknet on STARKPad's hosts (the catch-all skips only starknet, terminal, ...)
  const cfg = read("next.config.js");
  const rule = cfg.match(/\{ source: "\/:page\(\(\?!([^)]*)\)\[\^\/\.\]\+\)\/:rest\*", has: starkpad, destination: "\/starknet", permanent: false \}/);
  assert.ok(rule, "the STARKPad catch-all redirect is still there");
  assert.ok(!rule[1].split("|").includes("stocks"), "/stocks still redirects to /starknet");
  assert.ok(rule[1].split("|").includes("starknet"), "/starknet/stocks is not caught by it");
});

test("starkpad.fun only: with the gate on, the tab and both pages open on starkpad.fun; every other host keeps today's answer", () => {
  for (const h of ["starkpad.fun", "STARKPAD.FUN", "starkpad.fun:443", "localhost", "localhost:3100", "127.0.0.1"]) assert.equal(F.stocksBHost(h), true, h);
  for (const h of ["starkpad.unipad.club", "unipad.club", "www.unipad.club", "unipad.family", "0xvault.dev", "pad.cc", "starkpad.fun.evil.com", "evilstarkpad.fun", "www.starkpad.fun", "", null, undefined]) {
    assert.equal(F.stocksBHost(h), false, String(h));
  }
  // a UniPad host with the gate on answers as it does today: STARKPad's home on starkpad.unipad.club, a 404 on the rest
  assert.equal(G.gateOffAction("starkpad.unipad.club"), "home");
  for (const h of ["unipad.club", "unipad.family", "0xvault.dev", "pad.cc"]) assert.equal(G.gateOffAction(h), "notFound", h);
  // www.starkpad.fun is sent to the apex before any page renders
  assert.match(read("next.config.js"), /\{ source: "\/:path\*", has: \[\{ type: "host", value: "www\\\\\.starkpad\\\\\.fun" \}\], destination: "https:\/\/starkpad\.fun\/:path\*"/);

  // the tab row: TABS on the server and during hydration (Soon), Stocks opened after mount only where here.ts says so
  const here = read("components/starknet/stocks/here.ts");
  assert.match(here, /export const stocksBHereNow = \(\): boolean => STOCKS_B_ON && typeof window !== "undefined" && stocksBHost\(window\.location\.host\);/);
  assert.match(here, /useSyncExternalStore\(noSub, stocksBHereNow, \(\) => false\)/, "false on the server: hydration matches the Soon pill");
  const pg = read("app/(site)/starknet/page.tsx");
  assert.match(pg, /const stocksHere = useStocksBHere\(\);/);
  assert.match(pg, /const tabs = stocksHere \? STOCKS_FIRST : TABS, phoneMore = stocksHere \? STOCKS_FIRST_PHONE_MORE : PHONE_MORE;/);
  // owner 2026-12-19: Stocks is the main thing where it is open: first tab, in the phone row, the tab the page opens on
  assert.match(pg, /const STOCKS_FIRST = \[\.\.\.TABS\.filter\(\(t\) => t\.key === "stocks"\)\.map\(\(t\) => \(\{ \.\.\.t, soon: false, wide: false \}\)\), \.\.\.TABS\.filter\(\(t\) => t\.key !== "stocks"\)\];/);
  assert.match(pg, /const STOCKS_FIRST_PHONE_MORE = PHONE_MORE\.filter\(\(t\) => t\.key !== "stocks"\);/, "not under More on a phone");
  assert.match(pg, /const h = asked \?\? \(!e && stocksBHereNow\(\) \? "stocks" as Tab : null\);/, "no tab asked for on load: Stocks, only here");
  assert.match(pg, /if \(asked && \(!e \|\| !\(e as CustomEvent\)\.detail\?\.quiet\)\) scrollToTabs\(\);/, "the default tab does not scroll the page");
  assert.match(pg, /<PhoneNav tab=\{tab\} go=\{\(t\) => go\(t, true\)\} stocks=\{stocksHere\} \/>/);
  const pn = read("components/starknet/PhoneNav.tsx");
  assert.match(pn, /data-phone-nav="stocks"/, "Stocks is the raised centre button of the phone bar");
  assert.match(pn, /\{stocks && btn\("launch", "Launch", <Rocket size=\{20\} \/>\)\}/, "Launch stays in the bar");
  const hdr = read("components/Nav.tsx");
  assert.match(hdr, /const STARKPAD_LINKS_STOCKS: NavLink\[\] = \[\{ href: "\/starknet#stocks", label: "Stocks" \}, \.\.\.STARKPAD_LINKS\];/, "Stocks leads the header");
  assert.match(hdr, /const primary = stark \? \(stocksHere \? STARKPAD_LINKS_STOCKS : STARKPAD_LINKS\) : PRIMARY;/);
  assert.match(hdr, /\(!hash && frag === \(stocksHere \? "stocks" : "board"\)\)/, "the header lights the tab the page opened on");
  assert.match(pg, /\{tabs\.map\(\(t\) => t\.soon \? \(/);
  assert.match(pg, /phoneActive=\{phoneMore\.some\(\(t\) => t\.key === tab\)\} phoneTabs=\{phoneMore\.map\(/);
  assert.match(pg, /if \(raw === "stocks" && stocksBHereNow\(\)\) return "stocks";/, "#stocks opens the tab only here");
  assert.match(pg, /\{tab === "stocks" && \(stocksHere \? <StocksBTab \/> : STARKNET_STOCKS_ON && <StocksTab \/>\)\}/);
  assert.doesNotMatch(pg, /STOCKS_B_ON/, "the page never opens Stocks on the build flag alone");
});

test("CSP: STARKPad's connect-src lets the browser reach Layerswap and KyberSwap for its own checks", () => {
  const cfg = read("next.config.js");
  const csp = cfg.slice(cfg.indexOf("const STARKPAD_CSP_REPORT_ONLY = ["), cfg.indexOf('].join("; ");', cfg.indexOf("const STARKPAD_CSP_REPORT_ONLY = [")));
  const connect = csp.slice(csp.indexOf('"connect-src'), csp.indexOf('"frame-src'));
  for (const h of ["https://api.layerswap.io", "https://aggregator-api.kyberswap.com"]) assert.ok(connect.includes(`${h} `) || connect.includes(`${h}"`), h);
  const v = read("lib/client/stocksVerify.ts");
  assert.match(v, /const LS = "https:\/\/api\.layerswap\.io\/api\/v2";/);
  assert.match(v, /const KYBER = "https:\/\/aggregator-api\.kyberswap\.com\/robinhood\/api\/v1";/);
});

// ───────────────────────────── the quote ─────────────────────────────

const BUY_Q = { side: "buy", ticker: "NVDA", symbol: "S-NVDA", decimals: 18, pay: "50000000", expect: "265000000000000000", min: "263000000000000000", keeperFee: "250000", feeBps: 0, seconds: 22,
  costs: { layerswapUsd: 0.12, keeperUsdg: "250000", feeBps: 0 } };
const SELL_Q = { side: "sell", ticker: "NVDA", symbol: "S-NVDA", pay: "1000000000000000000", expect: "188100000", min: "187000000", keeperFee: "100000", feeBps: 25, waitS: 0, seconds: 25,
  costs: { layerswapUsd: 0.1, keeperUsdg: "100000", feeBps: 25, hyperlaneStrk: "0" } };

test("quote: a buy prints one STARKPad fee line (no route details), the minimum you get, the expected amount and ~1 min", async () => {
  const v = Q.quoteView(BUY_Q);
  assert.deepEqual(v.lines.map((l) => l.key), ["platform", "gas"]);
  assert.deepEqual(v.lines.map((l) => l.key), [...Q.BUY_FEE_KEYS]);
  const by = Object.fromEntries(v.lines.map((l) => [l.key, l.value]));
  assert.deepEqual(by, { platform: "0%", gas: "Shown in your wallet" });
  // owner 2026-12-15: the 2.5% Starknet fee is off, so a buy's fee line is the route's own 0.5% and its dollars
  const B0 = await import("../lib/starknet/stockRouteB.ts");
  assert.equal(B0.BUY_EXTRA_FEE_BPS, 0);
  assert.deepEqual(B0.buySplit(50_000_000n), { fee6: 0n, net6: 50_000_000n });
  assert.deepEqual(B0.buyFeeCall("0x1", B0.buySplit(50_000_000n).fee6), [], "no fee transfer is signed");
  const q3 = Q.quoteView({ ...BUY_Q, feeBps: 50, costs: { ...BUY_Q.costs, feeBps: 50, feeUsdg: "243000", extraFee6: "0" } });
  assert.equal(q3.lines.find((l) => l.key === "platform").value, "0.5% ($0.243)");
  for (const l of v.lines) assert.ok(l.label && l.label !== "-" && l.hint, l.key);
  for (const l of v.lines) assert.doesNotMatch(`${l.label} ${l.hint}`, /Robinhood|Layerswap|Kyber|Hyperlane/, l.key);
  assert.equal(v.minimum, "0.263 S-NVDA");
  assert.equal(v.expected, "≈ 0.265 S-NVDA");
  assert.equal(v.pay, "50 USDC");
  assert.equal(v.eta, "~1 min");
  assert.match(v.rate, /^1 S-NVDA ≈ 188\.67\d* USDC$/);
  assert.match(v.ifNotFilled, /come back/);
  assert.equal(Q.quoteMinimum(BUY_Q), 263000000000000000n);
});

test("quote: a sale prints the Hyperlane hook line instead of the delivery one, the minimum in USDC and ~45 s (+ any wait)", () => {
  const v = Q.quoteView(SELL_Q, 18);
  assert.deepEqual(v.lines.map((l) => l.key), [...Q.SELL_FEE_KEYS]);
  const by = Object.fromEntries(v.lines.map((l) => [l.key, l.value]));
  assert.equal(by.platform, "0.25%");
  assert.equal(v.minimum, "187 USDC");
  assert.equal(v.pay, "1 S-NVDA");
  assert.equal(v.eta, "~45 s");
  assert.equal(Q.quoteView({ ...SELL_Q, waitS: 40 }).eta, "~2 min");
});

test("quote: unknown values print \"-\", never 0", () => {
  const v = Q.quoteView({ side: "buy", ticker: "NVDA", symbol: "S-NVDA", pay: "", expect: "x", min: null, keeperFee: "", feeBps: undefined, costs: {} });
  const by = Object.fromEntries(v.lines.map((l) => [l.key, l.value]));
  assert.equal(by.platform, "-");
  for (const k of ["pay", "expected", "minimum", "rate"]) assert.equal(v[k], "-", k);
  assert.equal(Q.quoteMinimum({ min: "nope" }), null);
  assert.equal(Q.fmtEta(NaN), "-");
});

// ───────────────────────────── the timeline ─────────────────────────────

/** The states drawn in the design's §11.3 block (parenthesised notes dropped). */
function designStates() {
  const doc = readFileSync(new URL("../../docs/STOCK_ROUTE_B_DESIGN.md", import.meta.url), "utf8");
  const sec = doc.slice(doc.indexOf("### 11.3"), doc.indexOf("### 11.4"));
  const block = sec.slice(sec.indexOf("```") + 3, sec.indexOf("```", sec.indexOf("```") + 3));
  const out = { buy: new Set(), sell: new Set() };
  let side = null;
  for (const line of block.split("\n")) {
    if (line.startsWith("BUY")) side = "buy";
    if (line.startsWith("SELL")) side = "sell";
    if (!side) continue;
    for (const m of line.replace(/\([^)]*\)/g, "").matchAll(/\b[a-z][a-z_]+\b/g)) out[side].add(m[0]);
  }
  return out;
}

test("timeline: every §11.3 state has plain words and a step in the timeline (now or done)", () => {
  const d = designStates();
  assert.ok(d.buy.size >= 17 && d.sell.size >= 18, `parsed ${d.buy.size} buy / ${d.sell.size} sell states`);
  assert.deepEqual([...d.buy].sort(), [...T.BUY_STATES].sort(), "the page knows exactly the design's buy states");
  assert.deepEqual([...d.sell].sort(), [...T.SELL_STATES].sort(), "the page knows exactly the design's sell states");
  for (const side of ["buy", "sell"]) for (const s of d[side]) {
    const i = T.stateInfo(side, s);
    assert.ok(i.title !== "-" && i.detail !== "-" && i.action.text !== "-", `${side}/${s} has words`);
    assert.doesNotMatch(`${i.title} ${i.detail} ${i.action.text}`, /[–—]|unipad|launchy/i, `${side}/${s}`);
    const rows = T.timelineRows({ side, state: s });
    const r = rows.find((x) => x.state === s);
    assert.ok(r && (r.status === "now" || r.status === "done"), `${side}/${s} is drawn`);
    assert.equal(rows.filter((x) => x.status === "now").length <= 1, true, `${side}/${s}: one current step at most`);
  }
  // every server state is a page state (the server's own words never show "-")
  for (const s of ["confirmed", "submitted", "ls_pending", "funded", "bought", "relaying", "delivered", "refunded", "rescued", "abandoned"]) assert.ok(T.BUY_STATES.includes(s));
  assert.equal(T.stateInfo("buy", "made_up").title, "-");
});

test("timeline: the happy path in order, a branch keeps the steps reached, a held sale waits before release", () => {
  const titles = (o) => T.timelineRows(o).map((r) => `${r.state}:${r.status}`);
  assert.deepEqual(titles({ side: "buy", state: "funded", history: [{ state: "confirmed" }, { state: "submitted" }, { state: "ls_pending" }, { state: "funded" }] }),
    ["confirmed:done", "submitted:done", "ls_pending:done", "funded:now", "bought:todo", "relaying:todo", "delivered:todo"]);
  const exp = titles({ side: "buy", state: "refunding", history: [{ state: "confirmed" }, { state: "submitted" }, { state: "ls_pending" }, { state: "funded" }, { state: "expired" }, { state: "refunding" }] });
  assert.ok(exp.includes("funded:done") && exp.includes("expired:done") && exp.includes("refunding:now") && exp.includes("refunded:todo"), exp.join());
  assert.ok(!exp.includes("delivered:todo"), "a refund doesn't promise a delivery");
  const held = T.timelineRows({ side: "sell", state: "held", history: [{ state: "confirmed" }, { state: "submitted" }, { state: "burned" }, { state: "held" }] }).map((r) => r.state);
  assert.ok(held.indexOf("held") === held.indexOf("burned") + 1 && held.indexOf("released") === held.indexOf("held") + 1, held.join());
});

test("timeline: refund and rescue states say what happens and what the user can do", () => {
  for (const [side, s] of [["buy", "ls_failed"], ["buy", "expired"], ["buy", "refunding"], ["buy", "refund_relaying"], ["sell", "returning"], ["sell", "ls_failed"], ["sell", "home_refunded"], ["sell", "flushing"]]) {
    assert.equal(T.stateInfo(side, s).tone, "refund", `${side}/${s}`);
  }
  for (const s of ["expired", "refunding"]) {
    const i = T.stateInfo("buy", s);
    assert.equal(i.action.kind, "rescue", `${s}: the rescue is offered`);
    assert.match(i.action.text, /30-minute deadline/);
  }
  assert.equal(T.stateInfo("sell", "returning").action.kind, "rescue");
  for (const s of ["rescue_requested", "rescue_ready"]) assert.equal(T.stateInfo("buy", s).tone, "rescue");
  assert.match(T.stateInfo("sell", "held").action.text, /on its own/);
  assert.equal(T.etaSeconds("buy"), 60);
  assert.equal(T.etaSeconds("sell"), 45);
});

test("owner rule: a result shows only at delivered, refunded or returned WITH its success receipt; \"Sent\" is a status", () => {
  const rx = "0xabc";
  assert.equal(T.showResult({ side: "buy", state: "delivered", receipt: rx }), true);
  assert.equal(T.showResult({ side: "buy", state: "delivered" }), false, "no receipt, no result");
  assert.equal(T.showResult({ side: "buy", state: "refunded", receipts: { refunded: rx } }), true);
  assert.equal(T.showResult({ side: "sell", state: "returned", receipt: rx }), true);
  assert.equal(T.showResult({ side: "buy", state: "delivered", receipt: rx, showRow: false }), false, "the server's showRow wins");
  for (const s of ["submitted", "relaying", "bought", "sold", "ls_pending", "rescued", "ls_refunded"]) assert.equal(T.showResult({ side: "buy", state: s, receipt: rx }), false, s);
  assert.equal(T.stateInfo("buy", "submitted").final, false);
  // the client normaliser applies the same rule to a raw stored order
  const raw = API.normalizeOrder({ orderHash: `0x${"1".repeat(64)}`, side: "sell", ticker: "NVDA", state: "delivered", history: [{ state: "confirmed" }], receipts: { delivered: rx } });
  assert.equal(raw.showRow, true);
  assert.equal(raw.receipt, rx);
  assert.equal(API.normalizeOrder({ hash: `0x${"1".repeat(64)}`, state: "delivered", steps: [] }).showRow, false);
  assert.equal(API.normalizeOrders({ orders: [{ hash: "0x12" }, { hash: `0x${"2".repeat(64)}`, state: "submitted" }] }).length, 1, "malformed hashes dropped");
  // the page never prints a balance or a row from "submitted": the trade box only refreshes balances at a final state
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  assert.doesNotMatch(tb, /setBal|optimistic/i);
  assert.match(read("components/starknet/stocks/StatusTimeline.tsx"), /\{done && order\.receipt && resultHref && \(/);
});

// ───────────────────────────── the backing math ─────────────────────────────

test("backing: bigint ratio, backed / short / none, unknown prints \"-\"", () => {
  assert.equal(K.backingRatio(100n, 100n), 1_000_000n);
  assert.equal(K.fmtRatio(K.backingRatio(100n, 100n)), "1.0000 : 1");
  assert.equal(K.fmtRatio(K.backingRatio(100n, 150n)), "1.5000 : 1");
  assert.equal(K.fmtRatio(K.backingRatio(3n, 2n)), "0.6666 : 1", "rounded down");
  const big = 10n ** 30n;
  assert.equal(K.fmtRatio(K.backingRatio(big, big + 1n)), "1.0000 : 1", "18-dp sizes never go through a float");
  assert.equal(K.backingStatus(big, big + 1n), "backed");
  assert.equal(K.backingStatus(big + 1n, big), "short");
  assert.equal(K.backingStatus(0n, 5n), "none");
  assert.equal(K.backingRatio(0n, 5n), null);
  assert.equal(K.fmtRatio(null), "-");
  for (const [s, l] of [[null, 1n], [1n, null], [null, null]]) {
    assert.equal(K.backingStatus(s, l), "unknown");
    assert.equal(K.backingRatio(s, l), null);
  }
  assert.equal(K.STATUS_WORDS.unknown, "-");
  const row = { ticker: "NVDA", name: "S-NVIDIA", symbol: "S-NVDA", decimals: 18, sToken: "0x0abc", token: NVDA, router: STOCK.router };
  assert.deepEqual(K.backingView({ ...row, supply: "2500000000000000000", locked: "2500000000000000000" }), { supply: "2.5 S-NVDA", locked: "2.5 NVDA", ratio: "1.0000 : 1", status: "backed" });
  const half = K.backingView({ ...row, supply: null, locked: "1000000000000000000" });
  assert.deepEqual(half, { supply: "-", locked: "1 NVDA", ratio: "-", status: "unknown" });
  assert.deepEqual(K.backingView({ ...row, supply: "0", locked: "0" }), { supply: "0 S-NVDA", locked: "0 NVDA", ratio: "-", status: "none" });
  const bad = K.backingView({ ...row, supply: "abc", locked: null });
  assert.equal(bad.supply, "-");
  assert.equal(bad.locked, "-");
  assert.equal(bad.ratio, "-");
});

test("backing page: reads supply on Starknet and the router's balance on Robinhood Chain, cached briefly, failures are null", () => {
  const s = read("lib/server/starknet/sStocksBacked.ts");
  assert.match(s, /^import "server-only";/);
  assert.match(s, /snCall\(sToken, "total_supply"\)/);
  assert.match(s, /functionName: "balanceOf", args: \[router\]/);
  assert.match(s, /export const BACKED_TTL_MS = 20_000;/);
  assert.doesNotMatch(s, /\?\? 0n|\|\| 0n|: 0n\)/, "a failed read is never a zero");
  const pg = read("app/(site)/starknet/stocks/backed/page.tsx");
  assert.match(pg, /voyager\("contract", r\.sToken\)/);
  assert.match(pg, /\$\{RH\}\/address\/\$\{r\.router\}/);
  for (const w of ["validator", "Rate limits", "Guardian pause", "Hyperlane governance"]) assert.ok(pg.includes(w), w);
});

// ───────────────────────────── the rescue check (§5.7) ─────────────────────────────

const MAILBOX = "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const R_ORDER = { snUser: `0x${"1234".padStart(64, "0")}`, stock: NVDA, minIn: 49_750_000n, minRate: 10n ** 27n, keeperFee: 250_000n, feeBps: 0, deadline: 1_800_001_800n, salt: `0x${"ab".repeat(32)}`, lane: 0 };
const R_PAYTO = "0x000000000000000000000000000000000000bEEF";
const R_NOW = 1_800_000_000_000; // this browser's clock (ms)
const R_CUR = 5n; // the box's rescueSeq on Robinhood Chain
const R_SEQ = B.rescueSeqFor(R_CUR, R_NOW).seq; // the server's pick: max(rescueSeq + 1, unix ms)
/** A rescue request in the shape the server builds: ONE dispatch(4663, route, body, fee 0, Some(empty), Some(hook)), no approve. */
function rescueFixture(cfg, o = {}) {
  const body = B.rescueBody({ kind: B.KIND_BUY, order: R_ORDER, action: B.ACTION_PAY_TO_EVM, payTo: o.payTo ?? R_PAYTO, ...("bodySeq" in o ? (o.bodySeq === null ? {} : { seq: o.bodySeq }) : { seq: R_SEQ }) });
  return [
    ...(o.approve !== undefined ? [{ contract_address: STRK, entry_point: "approve", calldata: [o.spender ?? MAILBOX, ...u256(o.approve)] }] : []),
    { contract_address: MAILBOX, entry_point: "dispatch", calldata: [String(o.domain ?? 4663), ...u256(BigInt(o.route ?? cfg.route)), ...cairoBytes(body), ...u256(o.fee ?? 0n), ...(o.tail ?? ["0", "0", "0", "0", cfg.zeroFeeHook])] },
    ...(o.extra ?? []),
  ];
}

test("rescue seq (item 1): the body carries the server's number, accepted only above the box's last one and at most 10 minutes ahead", () => {
  const cfg = G.stocksBGate("1", FULL).config;
  const wire = B.buyToWire(R_ORDER);
  assert.equal(R_SEQ, BigInt(R_NOW), "the server's rule: max(rescueSeq + 1, unix ms)");
  const v = (o = {}, x = {}) => V.verifyRescue({ config: cfg, side: "buy", order: wire, payTo: R_PAYTO, calls: rescueFixture(cfg, o), seq: "seq" in x ? x.seq : R_SEQ.toString(), rescueSeq: x.rescueSeq ?? R_CUR, nowMs: R_NOW });
  assert.equal(v().length, 1, "the server's own answer passes");
  assert.equal(v({}, { seq: Number(R_SEQ) }).length, 1, "a number as JSON number passes too");
  // the old bug: a body built with the default seq (1) never matches what the server sends
  assert.throws(() => v({ bodySeq: null }), /isn't the one this page built/, "default seq 1 is refused");
  assert.throws(() => v({ bodySeq: R_SEQ + 1n }), /isn't the one this page built/, "a body with another number");
  for (const seq of [undefined, null, "", "abc", "-1", "1.5", "123456789012345678901"]) assert.throws(() => v({}, { seq }), /no rescue number/, String(seq));
  assert.throws(() => v({ bodySeq: R_CUR }, { seq: R_CUR.toString() }), /already used/, "not above the box's last number");
  assert.throws(() => v({}, { rescueSeq: R_SEQ }), /already used/, "another request landed since the server read the box");
  const ceiling = BigInt(R_NOW) + 600_000n;
  assert.equal(v({ bodySeq: ceiling }, { seq: ceiling.toString() }).length, 1, "10 minutes ahead is the limit");
  assert.throws(() => v({ bodySeq: ceiling + 1n }, { seq: (ceiling + 1n).toString() }), /too far ahead/, "a far-future number would lock later requests out");
  // a box whose last number is ahead of this clock: the server's max(rescueSeq + 1, now) is accepted
  const ahead = BigInt(R_NOW) + 5n, next = B.rescueSeqFor(ahead, R_NOW).seq;
  assert.equal(v({ bodySeq: next }, { seq: next.toString(), rescueSeq: ahead }).length, 1);
  const err = (() => { try { v({}, { seq: "" }); } catch (x) { return x; } })();
  assert.ok(V.isCheckFailure(err) && /Nothing was signed\./.test(err.message), "a refusal says nothing was signed");
  // the box's number is read from Robinhood Chain before the check, never taken from the server
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /const rescueSeq = await readRescueSeq\(config, saved\.side, saved\.order\);/);
  assert.match(st, /verifyRescue\(\{ config, side: saved\.side, order: saved\.order, payTo: to, calls: ans\.calls, seq: ans\.seq, rescueSeq \}\)/);
  assert.ok(st.indexOf("readRescueSeq(config") < st.indexOf("verifyRescue({") && st.indexOf("verifyRescue({") < st.indexOf("executeStarknet(conn, ok)"), "read, check, then sign");
});

test("rescue box read: RhStockRoute.rescueSeq(box) through this site's eth_call door, the box derived from the saved order", async () => {
  const cfg = G.stocksBGate("1", FULL).config;
  const wire = B.buyToWire(R_ORDER);
  const box = B.buyBoxOf(cfg, R_ORDER);
  const A = await import("../lib/starknet/stockRouteBAbi.ts");
  const { encodeFunctionData } = await import("viem");
  const want = encodeFunctionData({ abi: A.routeAbi, functionName: "rescueSeq", args: [box] });
  const real = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url, init) => { seen.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: `0x${"7".padStart(64, "0")}` }), { status: 200 }); };
    assert.equal(await V.readRescueSeq(cfg, "buy", wire), 7n);
    assert.match(seen[0].url, /\/api\/revoke\/rpc\?chain=robinhood$/);
    assert.deepEqual(seen[0].body.params, [{ to: cfg.route, data: want }, "latest"], "rescueSeq(the box this page derived) on the route");
    const { proxyRefusal } = await import("../lib/revoke/rpcProxy.ts");
    assert.equal(proxyRefusal("robinhood", seen[0].body), null, "the door serves exactly this call");
    globalThis.fetch = async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "x" } }), { status: 200 });
    await assert.rejects(V.readRescueSeq(cfg, "buy", wire), /Couldn't read your box's last rescue number.*Nothing was signed\./);
    globalThis.fetch = async () => new Response("{}", { status: 502 });
    await assert.rejects(V.readRescueSeq(cfg, "buy", wire), /Couldn't read your box/);
  } finally {
    globalThis.fetch = real;
  }
});

test("rescue hook (item 2): free, through the configured zero-fee hook only (Some(empty), Some(hook)); never None, 0 or the default hook", () => {
  const cfg = G.stocksBGate("1", FULL).config;
  const wire = B.buyToWire(R_ORDER);
  const v = (o = {}, config = cfg) => V.verifyRescue({ config, side: "buy", order: wire, payTo: R_PAYTO, calls: rescueFixture(cfg, o), seq: R_SEQ.toString(), rescueSeq: R_CUR, nowMs: R_NOW });
  const ok = v();
  assert.equal(ok.length, 1, "no approve at all");
  assert.deepEqual(ok[0].calldata.slice(-7).map(BigInt), [0n, 0n, 0n, 0n, 0n, 0n, BigInt(cfg.zeroFeeHook)], "fee 0, Some(empty bytes), Some(hook): the sale's shape");
  const fee = 10_178n * 10n ** 15n;
  assert.throws(() => v({ tail: ["1", "1"] }), /zero-fee hook/, "None, None = the mailbox's default hook (10.178 STRK)");
  assert.throws(() => v({ tail: ["0", "0", "0", "0", B.SN_DEFAULT_HOOK] }), /zero-fee hook/, "the default hook named outright");
  assert.throws(() => v({ tail: ["0", "0", "0", "0", "0"] }), /zero-fee hook/, "hook 0");
  assert.throws(() => v({ tail: ["0", "0", "0", "0", "0x123"] }), /zero-fee hook/, "another hook");
  assert.throws(() => v({ tail: ["0", "0", "0", "1"] }), /zero-fee hook/, "Some(empty) then None");
  assert.throws(() => v({ tail: ["1", "0", cfg.zeroFeeHook] }), /zero-fee hook/, "None then Some(hook)");
  assert.throws(() => v({ tail: ["0", "1", "1", "0xab", "0", cfg.zeroFeeHook] }), /zero-fee hook/, "hook metadata that isn't empty");
  assert.throws(() => v({ fee }), /charges a Hyperlane fee/, "the old 10.178 STRK fee");
  assert.throws(() => v({ fee: 1n }), /charges a Hyperlane fee/, "any fee at all");
  assert.throws(() => v({ approve: 0n }), /a call it shouldn't/, "any approve, even of 0");
  assert.throws(() => v({ fee, approve: fee }), /a call it shouldn't/, "the old approve + fee pair");
  assert.throws(() => v({ approve: 0n, spender: STOCK.router }), /a call it shouldn't/, "approves someone else");
  assert.throws(() => v({ extra: [{ contract_address: NVDA, entry_point: "transfer", calldata: ["0x1", "0x1", "0x0"] }] }), /a call it shouldn't/, "an extra call");
  assert.throws(() => v({ payTo: "0x000000000000000000000000000000000000dEaD" }), /isn't the one this page built/, "pays someone else");
  assert.throws(() => v({ route: "0x00000000000000000000000000000000000000fb" }), /isn't addressed to the stock route/, "another recipient");
  assert.throws(() => v({ domain: 1 }), /isn't addressed/, "another chain");
  for (const zeroFeeHook of [B.SN_DEFAULT_HOOK, "0x0"]) assert.throws(() => v({}, { ...cfg, zeroFeeHook }), /no zero-fee hook/, `config hook ${zeroFeeHook}`);
  assert.throws(() => V.verifyRescue({ config: cfg, side: "buy", order: wire, payTo: "0x12", calls: rescueFixture(cfg), seq: R_SEQ.toString(), rescueSeq: R_CUR, nowMs: R_NOW }), /Enter the EVM address/);
  assert.throws(() => V.verifyRescue({ config: cfg, side: "buy", order: wire, payTo: R_PAYTO, calls: [], seq: R_SEQ.toString(), rescueSeq: R_CUR, nowMs: R_NOW }), /isn't one message/);
  // the page's words follow: no fee to warn about any more
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.doesNotMatch(st, /about 10 STRK/);
  assert.match(st, /with no Hyperlane fee/);
});

test("rescue hook: the server's own rescueCalls, built as GET /rescue builds it, is JSON-equal to what this page signs", () => {
  const cfg = G.stocksBGate("1", FULL).config;
  const seq = B.rescueSeqFor(R_CUR, R_NOW).seq;
  const body = B.rescueBody({ kind: B.KIND_BUY, order: R_ORDER, action: B.ACTION_PAY_TO_EVM, payTo: R_PAYTO, seq });
  const server = B.rescueCalls({ mailbox: MAILBOX, route: cfg.route, body, zeroFeeHook: cfg.zeroFeeHook });
  assert.equal(server.length, 1, "exactly one call, no approve");
  assert.ok(server[0].calldata.every((x) => /^0x[0-9a-f]+$/.test(x)), "lowercase hex felts");
  assert.deepEqual(server[0].calldata.slice(-7), ["0x0", "0x0", "0x0", "0x0", "0x0", "0x0", `0x${BigInt(cfg.zeroFeeHook).toString(16)}`]);
  const signed = V.verifyRescue({ config: cfg, side: "buy", order: B.buyToWire(R_ORDER), payTo: R_PAYTO, calls: server, seq: seq.toString(), rescueSeq: R_CUR, nowMs: R_NOW });
  assert.deepEqual(signed, server, "the calls signed are the ones rebuilt here, equal to the answer");
  assert.deepEqual(rescueFixture(cfg).map((c) => ({ ...c, contract_address: `0x${BigInt(c.contract_address).toString(16)}`, calldata: c.calldata.map((x) => `0x${BigInt(x).toString(16)}`) })), server, "this file's fixture is the server's shape");
  // a sale's rescue too
  const sOrder = { snUser: R_ORDER.snUser, token: NVDA, amount: 10n ** 18n, minOut: 187_000_000n, keeperFee: 100_000n, feeBps: 25, deadline: 1_800_001_800n,
    lsId: `0x${"11".repeat(32)}`, lsReceiver: "0x0000000000000000000000000000000000000abc", lsAmount: 187_000_000n, lsExpiry: 1_800_001_200n, lsAll: false, salt: R_ORDER.salt, lane: 0 };
  const sWire = B.sellToWire(sOrder);
  const sBody = B.rescueBody({ kind: B.KIND_SELL, order: sOrder, action: B.ACTION_PAY_TO_EVM, payTo: R_PAYTO, seq });
  const sCalls = B.rescueCalls({ mailbox: MAILBOX, route: cfg.route, body: sBody, zeroFeeHook: cfg.zeroFeeHook });
  assert.deepEqual(V.verifyRescue({ config: cfg, side: "sell", order: sWire, payTo: R_PAYTO, calls: sCalls, seq: seq.toString(), rescueSeq: R_CUR, nowMs: R_NOW }), sCalls, "a sale's rescue");
  assert.throws(() => V.verifyRescue({ config: cfg, side: "buy", order: B.buyToWire(R_ORDER), payTo: R_PAYTO, calls: sCalls, seq: seq.toString(), rescueSeq: R_CUR, nowMs: R_NOW }), /isn't the one this page built/, "another order's rescue");
});

const R_ANSWER = {
  hash: `0x${"ab".repeat(32)}`, side: "sell", box: "0x00000000000000000000000000000000000000cc", action: "pay", payTo: R_PAYTO, seq: "1800000000000", fee: "0", calls: [{ contract_address: MAILBOX, entry_point: "dispatch", calldata: ["0x1237"] }],
  why: "lane_dead", runsAfter: "1800007200", pending: true, lane: { looksDead: true, waiting: 3, oldestWaitingMs: 960_000, lastDeliveredAt: null, deadAfterMs: 900_000 },
};

test("early rescue (item 3): the answer's why, runsAfter, pending and lane are read; a 409 carries the reason; unknown = null", async () => {
  const a = API.normalizeRescue(R_ANSWER);
  assert.deepEqual({ why: a.why, runsAfter: a.runsAfter, pending: a.pending, seq: a.seq, side: a.side, calls: a.calls.length }, { why: "lane_dead", runsAfter: 1_800_007_200, pending: true, seq: "1800000000000", side: "sell", calls: 1 });
  assert.deepEqual(a.lane, R_ANSWER.lane);
  assert.equal(API.normalizeRescue({ ...R_ANSWER, why: "expired", pending: false, lane: undefined }).lane, null);
  const junk = API.normalizeRescue({ why: "soon", runsAfter: "later", pending: "yes", seq: { x: 1 } });
  assert.deepEqual([junk.why, junk.runsAfter, junk.pending, junk.lane, junk.seq], [null, null, false, null, ""], "nothing made up");
  const real = globalThis.fetch;
  const seen = [];
  const answer = (status, body) => { globalThis.fetch = async (url) => { seen.push(String(url)); return new Response(JSON.stringify(body), { status }); }; };
  try {
    answer(200, R_ANSWER);
    const got = await API.stocksRescue(R_ANSWER.hash, R_PAYTO);
    assert.equal(got.why, "lane_dead");
    assert.match(seen[0], new RegExp(`/api/starknet/stock-route-b/rescue/${R_ANSWER.hash}\\?action=pay&payTo=${R_PAYTO}$`));
    const reason = "A rescue opens after the order's deadline, or earlier if deliveries to Starknet stall.";
    answer(409, { error: reason });
    await assert.rejects(API.stocksRescue(R_ANSWER.hash, R_PAYTO), (e) => e instanceof API.StocksApiError && e.status === 409 && e.message === reason);
    answer(404, { error: "Not found." });
    await assert.rejects(API.stocksRescue(R_ANSWER.hash, R_PAYTO), /isn't open yet.*keep it/, "dark: says it isn't open yet");
    answer(404, { error: "No such order." });
    await assert.rejects(API.stocksRescue(R_ANSWER.hash, R_PAYTO), /^Error: No such order\.$|No such order\./);
  } finally {
    globalThis.fetch = real;
  }
});

test("early rescue (item 3): offered before the deadline for unfinished orders whose value is still on Robinhood Chain, in plain words", async () => {
  const R = await import("../components/starknet/stocks/rescue.ts");
  const now = 1_800_000_000, before = now + 600, after = now - 1;
  for (const s of ["submitted", "ls_pending", "funded"]) assert.equal(R.rescueOffer("buy", s, before, now), "check", `buy/${s}`);
  for (const s of ["submitted", "burned", "held", "released"]) assert.equal(R.rescueOffer("sell", s, before, now), "check", `sell/${s}`);
  for (const s of ["bought", "relaying", "refund_relaying", "confirmed"]) assert.equal(R.rescueOffer("buy", s, before, now), "none", `buy/${s} before the deadline`);
  for (const s of ["bought", "relaying", "confirmed", "funded"]) assert.equal(R.rescueOffer("buy", s, after, now), "open", `buy/${s} after the deadline`);
  for (const s of ["expired", "refunding"]) assert.equal(R.rescueOffer("buy", s, before, now), "open", `buy/${s}`);
  assert.equal(R.rescueOffer("sell", "returning", null, now), "open");
  for (const s of ["delivered", "refunded", "ls_refunded", "rescued", "rescue_ready", "abandoned", "quoted", "made_up"]) assert.equal(R.rescueOffer("buy", s, after, now), "none", `buy/${s}`);
  for (const s of ["returned", "rescued", "rescue_ready"]) assert.equal(R.rescueOffer("sell", s, after, now), "none", `sell/${s}`);
  for (const side of ["buy", "sell"]) assert.equal(R.rescueOffer(side, "rescue_requested", before, now), "check", `${side}: a newer request may replace a pending one`);
  // the early list is the server's own (rescueOpen with a dead lane, before the deadline), less "confirmed"
  const lane = { looksDead: true, waiting: 1, oldestWaitingMs: 1, lastDeliveredAt: null, deadAfterMs: 1 };
  for (const [side, list] of [["buy", T.BUY_STATES], ["sell", T.SELL_STATES]]) for (const state of list) {
    const server = B.rescueOpen({ side, state, deadline: 2_000n, nowS: 1_000n, delayS: 7_200n, lane }).open;
    assert.equal(server, state === "confirmed" || R.EARLY_STATES[side].includes(state), `${side}/${state}`);
  }
  assert.equal(R.orderEndS("buy", B.buyToWire(R_ORDER)), 1_800_001_800);
  assert.equal(R.orderEndS("sell", { deadline: "1800001800", lsExpiry: "1800001200" }), 1_800_001_200, "a sale ends at its Layerswap expiry when that is first");
  assert.equal(R.orderEndS("buy", {}), null);
  assert.equal(R.runsIn(now + 2_400, now), "in about 40 min");
  assert.equal(R.runsIn(now + 7_200, now), "in about 2 h");
  assert.equal(R.runsIn(now - 5, now), "now");
  assert.equal(R.runsIn(null, now), "-");
  assert.match(R.WHY_WORDS.expired, /deadline/);
  assert.match(R.WHY_WORDS.lane_dead, /stalled.*before the deadline/);
  assert.match(R.PAUSE_WORDS, /paused: no fill and no refund/);
  assert.match(R.PAUSE_WORDS, /until the rescue runs, or until the guardian vetoes it/);
  assert.match(R.REPLACE_WORDS, /already pending.*replaces it/);
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /const offer = rescueOffer\(order\.side, order\.state, saved \? orderEndS\(saved\.side, saved\.order\) : null\);/);
  assert.match(st, /\{offer !== "none" && <RescuePanel order=\{order\} saved=\{saved\} offer=\{offer\} \/>\}/);
  assert.match(st, /setAns\(await stocksRescue\(order\.hash, to\)\);/);
  assert.match(st, /if \(e instanceof StocksApiError && e\.status === 409\) setClosed\(m\);/, "a 409 shows its reason in place");
  assert.match(st, /data-testid="sn-stocks-b-rescue-closed">Not open yet: \{closed\}/);
  assert.match(st, /\{ans\.why \? WHY_WORDS\[ans\.why\] : "-"\}/);
  assert.match(st, /fmtDate\(ans\.runsAfter, \{ time: true \}\)\}<\/span> \(\{runsIn\(ans\.runsAfter\)\}\)/, "runsAfter shown");
  assert.match(st, /data-testid="sn-stocks-b-rescue-pause">\{PAUSE_WORDS\}/, "the pause is explained before signing");
  assert.match(st, /\{ans\.pending && <p className="text-amber-200">\{REPLACE_WORDS\}<\/p>\}/);
  assert.ok(st.indexOf("{PAUSE_WORDS}") < st.indexOf("Sign the rescue"), "the words come before the button");
});

test("order status (item 4): rescuePending, rescue and the notes on the order, in the list, and every server state has words", async () => {
  const o = API.normalizeOrder({ hash: `0x${"ab".repeat(32)}`, side: "buy", ticker: "NVDA", state: "funded", steps: [], showRow: false, receipt: null, rescuePending: true, note: "A rescue request is pending for this order: the keeper leaves its box alone." });
  assert.equal(o.rescuePending, true);
  assert.match(o.note, /pending/);
  assert.equal(API.normalizeOrder({ state: "funded" }).rescuePending, false, "absent = false");
  assert.equal(API.normalizeOrder({ state: "funded", rescuePending: "yes" }).rescuePending, false, "only a real true");
  const o2 = API.normalizeOrder({ state: "rescue_requested", rescue: { notBefore: 1_800_007_200, action: 1, before: "funded" } });
  assert.deepEqual(o2.rescue, { notBefore: 1_800_007_200, action: 1, before: "funded" });
  assert.equal(API.normalizeOrder({ state: "funded", rescue: null }).rescue, null);
  assert.deepEqual(API.normalizeOrder({ state: "rescue_requested", rescue: { notBefore: 0 } }).rescue, { notBefore: null, action: null, before: "" }, "unknown = null, never 0");
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /\{order\.rescue && \(order\.state === "rescue_requested" \|\| order\.state === "rescue_ready"\) && \(/, "notBefore shown while a rescue waits");
  assert.match(st, /fmtDate\(order\.rescue\.notBefore, \{ time: true \}\)\}<\/span> \(\{runsIn\(order\.rescue\.notBefore\)\}\)\./);
  // a veto or a lapsed window returns the order to its earlier state with the server's note, shown as it is
  assert.match(st, /\) : order\.note \? <p className="mt-1 text-mut" data-testid="sn-stocks-b-note">\{order\.note\}<\/p> : null\}/);
  const back = T.timelineRows({ side: "buy", state: "funded", history: [{ state: "confirmed" }, { state: "submitted" }, { state: "ls_pending" }, { state: "funded" }, { state: "rescue_requested" }, { state: "funded" }] });
  assert.ok(back.some((r) => r.state === "funded" && r.status === "now") && !back.some((r) => r.state.startsWith("rescue")), back.map((r) => `${r.state}:${r.status}`).join());
  const R = await import("../components/starknet/stocks/rescue.ts");
  assert.equal(R.KEEPER_WORDS.startsWith("STARKPad completes the rescue for you once it's ready"), true);
  assert.match(T.stateInfo("buy", "rescue_ready").action.text, /^STARKPad completes the rescue for you once it's ready/);
  assert.match(T.stateInfo("sell", "rescue_requested").action.text, /STARKPad completes the rescue for you once it's ready/);
  assert.match(T.stateInfo("buy", "rescued").detail, /EVM address/);
  assert.match(st, /\{FREE_WORDS\} \{KEEPER_WORDS\}/, "said before signing too");
  assert.match(st, /\{order\.rescuePending \? \(\s*<p className="mt-1 text-violet-200" data-testid="sn-stocks-b-rescue-pending"><span className="font-semibold">Rescue pending:<\/span> \{order\.note \|\| PENDING_WORDS\}<\/p>/);
  const mo = read("components/starknet/stocks/MyOrders.tsx");
  assert.match(mo, /\{o\.rescuePending && <span [^>]*data-testid="sn-stocks-b-order-rescue-pending"[^>]*>Rescue pending<\/span>\}/);
  // the server's own state list (lib/starknet/stockRouteB.ts BuyState / SellState): each has words on its side
  const lib = read("lib/starknet/stockRouteB.ts");
  for (const [side, name] of [["buy", "BuyState"], ["sell", "SellState"]]) {
    const m = lib.match(new RegExp(`export type ${name} = ([^;]+);`));
    assert.ok(m, name);
    const states = [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]);
    assert.ok(states.includes("rescue_requested") && states.includes("rescued"), `${name} carries the rescue states`);
    for (const s of states) assert.notEqual(T.stateInfo(side, s).title, "-", `${side}/${s} has words`);
  }
  const req = T.stateInfo("buy", "rescue_requested");
  assert.equal(req.tone, "rescue");
  assert.match(req.detail, /paused \(no fill, no refund\)/);
  assert.match(req.detail, /vetoes/);
  assert.deepEqual([T.stateInfo("sell", "rescued").final, T.stateInfo("sell", "rescued").tone], [true, "done"]);
  const rows = T.timelineRows({ side: "buy", state: "rescue_requested", history: [{ state: "confirmed" }, { state: "submitted" }, { state: "ls_pending" }, { state: "funded" }, { state: "rescue_requested" }] });
  assert.ok(rows.some((r) => r.state === "rescue_requested" && r.status === "now") && rows.some((r) => r.state === "rescued" && r.status === "todo"), rows.map((r) => `${r.state}:${r.status}`).join());
});

test("the browser checks before signing: own Kyber and Layerswap quotes, R4 floors, Layerswap's swap record, calls it built", () => {
  const s = read("lib/client/stocksVerify.ts");
  assert.match(s, /"x-client-id": "starkpad"/);
  assert.match(s, /buyOrderProblems\(o,/);
  assert.match(s, /sellOrderProblems\(o,/);
  assert.match(s, /checkBuySwap\(swap,/);
  assert.match(s, /checkSellSwap\(swap, action,/);
  assert.match(s, /buyHash\(o\)\.toLowerCase\(\) !== a\.hash\.toLowerCase\(\)/);
  assert.match(s, /sellCallsProblem\(normCalls\(a\.calls\), want\)/);
  assert.match(s, /return \{ calls: sellCallsB\(want\)/, "a sale signs the call built here");
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  assert.ok(tb.indexOf("saveOrder(saved)") < tb.indexOf("executeStarknet(conn, v.calls)"), "the order is kept before the wallet opens");
  assert.equal((tb.match(/executeStarknet\(/g) ?? []).length, 1, "one signature");
});

// ───────────────────────────── the Layerswap rescue (action 2) ─────────────────────────────

const LS_SEQ = 30_264_583n;
const LS_ID = B.lsId32(LS_SEQ);
const LS_RECV = "0x1111111111111111111111111111111111111112";
const LS_OTHER = "0x3333333333333333333333333333333333333334";
const LS_AMT = 49_900_000n;
const LS_CREATED_MS = R_NOW - 60_000; // the swap was made a minute before this browser's clock
const LS_EXPIRY = BigInt(Math.floor(LS_CREATED_MS / 1000) + B.LS_EXPIRY_S);
const LS_DELAY = 7_200n;
const LS_SEND_BY = LS_EXPIRY - LS_DELAY - 600n; // the server's own rule
/** The rescue swap as Layerswap shows it, its deposit action, and GET /rescue?action=layerswap's answer for it,
 *  built the way lib/server/starknet/stockRouteB.ts builds it. `o` bends one value at a time. */
async function lsFixture(cfg, o = {}) {
  const { encodeFunctionData } = await import("viem");
  const A = await import("../lib/starknet/stockRouteBAbi.ts");
  const homeBox = B.homeBoxOf(cfg, R_ORDER.snUser);
  const swap = {
    id: "rs1-0f3c2a9b", status: "user_transfer_pending", created_date: new Date(LS_CREATED_MS).toISOString(),
    source_network: { name: "ROBINHOOD_MAINNET" }, source_token: { symbol: "USDG" }, destination_network: { name: "STARKNET_MAINNET" }, destination_token: { symbol: "USDC" },
    destination_address: R_ORDER.snUser, refund_address: homeBox, requested_amount: "49.9", metadata: { sequence_number: Number(LS_SEQ) }, ...o.swap,
  };
  const recv = o.actionReceiver ?? LS_RECV;
  const action = {
    type: "transfer", step: "deposit", to_address: o.depository ?? B.LS_DEPOSITORY_RH,
    call_data: encodeFunctionData({ abi: A.depositoryAbi, functionName: "depositERC20", args: [LS_ID, B.USDG, recv, LS_AMT] }),
    encoded_args: [LS_ID, B.USDG, recv, LS_AMT.toString()],
  };
  const ls = { swapId: swap.id, lsId: LS_ID, lsReceiver: LS_RECV, lsAmount: LS_AMT.toString(), lsExpiry: LS_EXPIRY.toString(), sendBy: LS_SEND_BY.toString(), ...o.ls };
  const body = B.rescueBody({ kind: B.KIND_BUY, order: R_ORDER, action: o.bodyAction ?? B.ACTION_LAYERSWAP, lsId: ls.lsId, lsReceiver: ls.lsReceiver, lsAmount: BigInt(ls.lsAmount), lsExpiry: BigInt(ls.lsExpiry), seq: R_SEQ });
  const calls = B.rescueCalls({ mailbox: MAILBOX, route: cfg.route, body, zeroFeeHook: cfg.zeroFeeHook });
  const answer = API.normalizeRescue({
    hash: `0x${"ab".repeat(32)}`, side: "buy", box: B.buyBoxOf(cfg, R_ORDER), action: "layerswap", seq: R_SEQ.toString(), fee: "0", calls: o.calls ?? calls,
    why: "expired", runsAfter: String(Math.floor(R_NOW / 1000) + 7_200), pending: false,
    layerswap: { ...ls, depository: B.LS_DEPOSITORY_RH, receive6: "49800000", minReceive6: "49700000", unchecked: [] }, risks: [B.LS_REFUND_RISK],
  });
  return { swap, action, answer, calls, homeBox };
}

test("Layerswap rescue (item 1): buys offer it beside the pay rescue, GET ?action=layerswap, and a 409 / 503 shows where the money is with nothing to sign", async () => {
  const R = await import("../components/starknet/stocks/rescue.ts");
  assert.deepEqual(R.rescueChoices("buy"), ["pay", "layerswap"]);
  assert.deepEqual(R.rescueChoices("sell"), ["pay"], "a sale box holds stock: only the pay rescue");
  assert.match(R.HOW_WORDS.layerswap, /to your Starknet wallet through Layerswap, as USDC/);
  const cfg = G.stocksBGate("1", FULL).config;
  const { answer } = await lsFixture(cfg);
  const raw = { hash: answer.hash, side: "buy", box: answer.box, action: "layerswap", seq: answer.seq, fee: "0", calls: answer.calls, why: "expired", runsAfter: "1800007200", pending: false,
    layerswap: { swapId: "rs1-0f3c2a9b", lsId: LS_ID, lsReceiver: LS_RECV, lsAmount: "49900000", lsExpiry: LS_EXPIRY.toString(), sendBy: LS_SEND_BY.toString(), depository: B.LS_DEPOSITORY_RH, receive6: "49800000", minReceive6: null, unchecked: ["refund address"] },
    risks: [B.LS_REFUND_RISK] };
  const a = API.normalizeRescue(raw);
  assert.equal(a.action, "layerswap");
  assert.deepEqual({ ...a.layerswap }, { swapId: "rs1-0f3c2a9b", lsId: LS_ID, lsReceiver: LS_RECV, lsAmount: "49900000", lsExpiry: LS_EXPIRY.toString(), sendBy: Number(LS_SEND_BY), depository: B.LS_DEPOSITORY_RH, receive6: "49800000", minReceive6: null, unchecked: ["refund address"] });
  assert.deepEqual(a.risks, [B.LS_REFUND_RISK]);
  assert.equal(API.normalizeRescue({ ...raw, layerswap: { ...raw.layerswap, sendBy: "soon" } }).layerswap.sendBy, null, "unknown = null, never 0");
  assert.equal(API.normalizeRescue({ ...R_ANSWER }).layerswap, null, "a pay answer has no swap");
  assert.equal(API.normalizeRescue({ ...R_ANSWER, action: undefined }).action, "pay");
  const real = globalThis.fetch;
  const seen = [];
  const answerWith = (status, body) => { globalThis.fetch = async (url) => { seen.push(String(url)); return new Response(JSON.stringify(body), { status }); }; };
  const caught = async (p) => { try { await p; } catch (e) { return e; } assert.fail("should reject"); };
  try {
    answerWith(200, raw);
    assert.equal((await API.stocksRescueLayerswap(raw.hash)).layerswap.lsId, LS_ID);
    assert.match(seen[0], new RegExp(`/api/starknet/stock-route-b/rescue/${raw.hash}$`), "audit L4: a POST, no query");
    // 409: Layerswap holds it (the server's lsHoldingWire), the support page, swap id and transaction
    const held = B.lsHoldingWire({ where: "layerswap", leg: "buy", swapId: "ls1-9a8b7c6d", status: "ls_transfer_pending", refundTo: "starknet_wallet", tx: "0x0123abc" });
    answerWith(409, { error: held.note, holding: held });
    let e = await caught(API.stocksRescueLayerswap(raw.hash));
    assert.ok(e instanceof API.StocksApiError && e.status === 409);
    assert.deepEqual(API.rescueHolding(e), { where: "layerswap", note: held.note, support: B.LS_SUPPORT_URL, swapId: "ls1-9a8b7c6d", tx: "0x0123abc" });
    assert.match(API.rescueHolding(e).note, /No contract can move it/);
    // a support link that isn't Layerswap's own help page is dropped
    answerWith(409, { error: held.note, holding: { ...held, support: "https://layerswap.io.evil.example/help" } });
    assert.equal(API.rescueHolding(await caught(API.stocksRescueLayerswap(raw.hash))).support, null);
    // already refunded (no double rescue): its note, no support link
    const refunded = B.lsHoldingWire({ where: "refunded", leg: "buy", swapId: "ls1-9a8b7c6d", to: "starknet_wallet", tx: "0xfeed" });
    answerWith(409, { error: refunded.note, holding: refunded });
    assert.deepEqual(API.rescueHolding(await caught(API.stocksRescueLayerswap(raw.hash))), { where: "refunded", note: refunded.note, support: null, swapId: "ls1-9a8b7c6d", tx: "0xfeed" });
    // 503: Layerswap unreachable, no action, the server's note
    const down = "Couldn't reach Layerswap to set up the rescue swap. Nothing was created or sent: try again shortly, or use the pay rescue.";
    answerWith(503, { error: down });
    assert.deepEqual(API.rescueHolding(await caught(API.stocksRescueLayerswap(raw.hash))), { where: "unknown", note: down, support: null, swapId: null, tx: null });
    const unk = B.lsHoldingWire({ where: "unknown", leg: "buy", swapId: "ls1-9a8b7c6d" });
    answerWith(503, { error: unk.note, holding: unk });
    assert.deepEqual(API.rescueHolding(await caught(API.stocksRescueLayerswap(raw.hash))), { where: "unknown", note: unk.note, support: B.LS_SUPPORT_URL, swapId: "ls1-9a8b7c6d", tx: null });
    answerWith(400, { error: "Send action=pay" });
    assert.equal(API.rescueHolding(await caught(API.stocksRescueLayerswap(raw.hash))), null, "any other refusal is a plain error");
    assert.equal(API.rescueHolding(new Error("x")), null);
    answerWith(404, { error: "Not found." });
    await assert.rejects(API.stocksRescueLayerswap(raw.hash), /isn't open yet.*keep it/, "dark: says it isn't open yet");
  } finally {
    globalThis.fetch = real;
  }
  // the panel: the choice, the request, the holding shown in place of anything to sign
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /const choices = rescueChoices\(order\.side\);/);
  assert.match(st, /if \(how === "layerswap"\) setAns\(await stocksRescueLayerswap\(order\.hash\)\);\n\s*else setAns\(await stocksRescue\(order\.hash, to\)\);/);
  assert.match(st, /const held = how === "layerswap" \? rescueHolding\(e\) : null;\n\s*if \(held\) setHold\(held\);/);
  const catchAt = st.indexOf("const held = how ===");
  assert.ok(catchAt > 0 && st.indexOf("if (held) setHold(held);") < st.indexOf("setClosed(m)"), "a Layerswap 409 / 503 shows the holding first");
  assert.match(st, /data-testid="sn-stocks-b-rescue-held"[^>]*>\s*<p><span className="font-semibold">\{LS_HELD_WORDS\}<\/span> \{hold\.note\}<\/p>/);
  assert.match(st, /\{hold\.support && \(\s*<>\s*<SupportLink href=\{hold\.support\} \/>\s*<CopyField label="Swap id" value=\{hold\.swapId \?\? "-"\} \/>\s*<CopyField label="Transaction" value=\{hold\.tx \?\? "-"\} \/>/);
  assert.match(st, /\{value !== "-" && \(\s*<button.*?navigator\.clipboard\?\.writeText\(value\)/s, "a copy button for every known value, none for \"-\"");
  assert.equal(R.LS_HELD_WORDS, "Nothing to sign.");
  // a holding never reaches the sign button: setHold leaves ans null, and only ans renders "Sign the rescue"
  assert.ok(st.indexOf("{ans && (") < st.indexOf("Sign the rescue") && st.indexOf("{hold && (") < st.indexOf("{ans && ("));
});

test("Layerswap rescue (item 2): the body is rebuilt with action 2 and checked against Layerswap's own swap and Robinhood Chain; every mismatch is refused", async () => {
  const cfg = G.stocksBGate("1", FULL).config;
  const wire = B.buyToWire(R_ORDER);
  const f = await lsFixture(cfg);
  // the fixture is what the server itself accepts (checkLsRescueSwap) for a box holding exactly lsAmount
  const nowS = BigInt(Math.floor(R_NOW / 1000));
  const srv = B.checkLsRescueSwap(f.swap, f.action, { snUser: R_ORDER.snUser, homeBox: f.homeBox, lsDepository: cfg.lsDepository, receivers: [LS_RECV], balance: LS_AMT, cap: 10n ** 12n, runsAfter: nowS + LS_DELAY, nowS });
  assert.deepEqual([srv.problems, srv.lsExpiry], [[], LS_EXPIRY], "the server's own check passes this fixture");
  const v = (x = {}, g = f) => V.checkLsRescue({ config: cfg, side: "buy", order: wire, wallet: R_ORDER.snUser, answer: g.answer, swap: g.swap, action: g.action, receivers: [LS_OTHER, LS_RECV], boxUsdg: LS_AMT, rescueSeq: R_CUR, nowMs: R_NOW, ...x });
  const ok = v();
  assert.deepEqual(ok.calls, f.calls, "the calls signed are the ones rebuilt here, equal to the server's");
  assert.deepEqual([ok.swapId, ok.lsAmount, ok.lsExpiry, ok.sendBy], ["rs1-0f3c2a9b", LS_AMT, LS_EXPIRY, Number(LS_SEND_BY)]);
  assert.equal(ok.calls.length, 1, "one zero-fee dispatch, no approve");
  assert.deepEqual(ok.calls[0].calldata.slice(-7).map(BigInt), [0n, 0n, 0n, 0n, 0n, 0n, BigInt(cfg.zeroFeeHook)]);
  assert.deepEqual(v({ receivers: [LS_RECV.toUpperCase().replace("0X", "0x")] }).calls, f.calls, "the whitelist compares addresses, not their case");
  const no = (x, g, re, why) => {
    let err;
    try { v(x, g); } catch (e) { err = e; }
    assert.ok(err && V.isCheckFailure(err), `${why}: refused`);
    assert.match(err.message, re, why);
    assert.match(err.message, /Nothing was signed\.$/, why);
  };
  // a wrong receiver: the server's lsReceiver isn't Layerswap's, or the swap pays someone else
  no({}, await lsFixture(cfg, { ls: { lsReceiver: LS_OTHER } }), /the server's deposit isn't the one Layerswap shows/, "server's receiver isn't Layerswap's");
  no({}, await lsFixture(cfg, { swap: { destination_address: `0x${"9".repeat(63)}` } }), /doesn't pay your Starknet wallet/, "the swap pays another Starknet account");
  no({}, await lsFixture(cfg, { swap: { refund_address: LS_OTHER } }), /refunds don't go to your home box/, "refunds to someone else");
  // a wrong depository: the deposit goes elsewhere, or this page's config names another one
  no({}, await lsFixture(cfg, { depository: LS_OTHER }), /doesn't go to Layerswap's Depository/, "deposit to another contract");
  no({ config: { ...cfg, lsDepository: LS_OTHER } }, f, /Layerswap's Depository/, "a config naming another Depository");
  // lsAmount above the box's USDG
  no({ boxUsdg: LS_AMT - 1n }, f, /more USDG than your buy box holds/, "lsAmount above the box");
  no({ boxUsdg: 0n }, f, /more USDG than your buy box holds/, "an empty box");
  // an expiry that doesn't match the swap's creation time + LS_EXPIRY_S (the body built with it, so only the expiry is off)
  for (const d of [1n, -1n, 3_600n]) no({}, await lsFixture(cfg, { ls: { lsExpiry: (LS_EXPIRY + d).toString() } }), /expiry isn't the swap's creation time plus 5 hours/, `expiry ${d > 0n ? "+" : ""}${d} s`);
  no({}, await lsFixture(cfg, { swap: { created_date: undefined } }), /no creation time/, "no creation time to check against");
  // a receiver that isn't on the Depository's on-chain whitelist
  no({ receivers: [LS_OTHER] }, f, /receiver isn't on the Depository's whitelist/, "receiver not whitelisted");
  no({ receivers: [] }, f, /receiver isn't on the Depository's whitelist/, "an empty whitelist");
  // and the rest of the shape
  no({}, await lsFixture(cfg, { ls: { swapId: "rs2-11112222" } }), /server's swap isn't the one Layerswap shows/, "another swap id");
  no({}, await lsFixture(cfg, { swap: { metadata: { sequence_number: Number(LS_SEQ) + 1 } } }), /deposit id isn't the swap's/, "a deposit id for another swap");
  no({}, await lsFixture(cfg, { swap: { destination_token: { symbol: "ETH" } } }), /isn't USDG to USDC/, "another token");
  no({}, await lsFixture(cfg, { bodyAction: B.ACTION_PAY_TO_EVM }), /isn't the one this page built/, "a body with another action");
  no({}, await lsFixture(cfg, { calls: [{ contract_address: STRK, entry_point: "approve", calldata: [MAILBOX, "0x1", "0x0"] }, ...f.calls] }), /a call it shouldn't/, "an extra approve");
  no({}, await lsFixture(cfg, { ls: { lsAmount: "0" } }), /deposits nothing|deposit isn't the one Layerswap shows/, "nothing to deposit");
  no({ answer: { ...f.answer, layerswap: { ...f.answer.layerswap, lsId: "0x12" } } }, f, /malformed/, "a malformed deposit id");
  no({ side: "sell" }, f, /only a buy box's USDG/, "a sale");
  no({ wallet: `0x${"5".repeat(63)}` }, f, /another Starknet wallet/, "another connected wallet");
  no({ nowMs: (Number(LS_SEND_BY) + 1) * 1000 }, f, /time to send this rescue has passed/, "past the send-by time");
  no({}, await lsFixture(cfg, { ls: { sendBy: LS_EXPIRY.toString() } }), /send-by time/, "a send-by time at or after the expiry");
  no({ rescueSeq: R_SEQ }, f, /already used/, "the rescue number is checked as for the pay rescue");
  no({ answer: { ...f.answer, layerswap: null } }, f, /has no Layerswap swap/, "no swap in the answer");
  // the panel reads, checks, then signs (the pay rescue's order kept)
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /\? \(await verifyLsRescue\(\{ config, side: saved\.side, order: saved\.order, wallet: conn\.address, answer: ans, rescueSeq \}\)\)\.calls/);
  assert.ok(st.indexOf("readRescueSeq(config") < st.indexOf("verifyLsRescue({") && st.indexOf("verifyLsRescue({") < st.indexOf("executeStarknet(conn, ok)"), "read, check, then sign");
  // shown before signing: the send-by time (local, plus "in X min") and the refund risk
  const R = await import("../components/starknet/stocks/rescue.ts");
  assert.equal(R.sendByIn(Number(LS_SEND_BY), Number(LS_SEND_BY) - 2_520), "in 42 min");
  assert.equal(R.sendByIn(Number(LS_SEND_BY), Number(LS_SEND_BY) - 59), "in 0 min", "rounded down: never more time than there is");
  assert.equal(R.sendByIn(Number(LS_SEND_BY), Number(LS_SEND_BY) + 1), "passed");
  assert.equal(R.sendByIn(null), "-");
  assert.match(st, /<span className="font-semibold">Send by:<\/span> <span className="num">\{lsa\.sendBy === null \? "-" : fmtDate\(lsa\.sendBy, \{ time: true \}\)\}<\/span> \(\{sendByIn\(lsa\.sendBy\)\}\)\./);
  assert.match(st, /\(ans\.risks\.length \? ans\.risks : \[LS_REFUND_RISK\]\)\.map/);
  assert.ok(st.indexOf("sn-stocks-b-rescue-send-by") < st.indexOf("Sign the rescue") && st.indexOf("sn-stocks-b-rescue-risk") < st.indexOf("Sign the rescue"), "said before the button");
  assert.equal(R.fmt6("49900000", "USDG"), "49.9 USDG");
  assert.equal(R.fmt6(null, "USDC"), "-");
  assert.equal(R.fmt6("", "USDC"), "-");
});

test("Layerswap rescue (item 2): the swap is read from Layerswap and the whitelist and the box's USDG from Robinhood Chain, then checked", async () => {
  const cfg = G.stocksBGate("1", FULL).config;
  const wire = B.buyToWire(R_ORDER);
  const f = await lsFixture(cfg);
  const A = await import("../lib/starknet/stockRouteBAbi.ts");
  const { encodeFunctionResult, decodeFunctionData } = await import("viem");
  const { proxyRefusal } = await import("../lib/revoke/rpcProxy.ts");
  const box = B.buyBoxOf(cfg, R_ORDER);
  const real = globalThis.fetch;
  const door = [];
  const serve = (x = {}) => {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const json = (b, status = 200) => new Response(JSON.stringify(b), { status });
      if (u === `https://api.layerswap.io/api/v2/swaps/${f.swap.id}`) return json({ data: { swap: x.swap ?? f.swap } });
      if (u === `https://api.layerswap.io/api/v2/swaps/${f.swap.id}/deposit_actions`) return json({ data: [x.action ?? f.action] });
      if (/\/api\/revoke\/rpc\?chain=robinhood$/.test(u)) {
        const b = JSON.parse(init.body);
        door.push(b);
        const { to, data } = b.params[0];
        if (to.toLowerCase() === B.LS_DEPOSITORY_RH.toLowerCase()) {
          return x.whitelistDown ? json({ error: { code: -32000 } }) : json({ result: encodeFunctionResult({ abi: A.depositoryAbi, functionName: "getWhitelistedAddresses", result: x.receivers ?? [LS_RECV] }) });
        }
        if (to.toLowerCase() === B.USDG.toLowerCase()) {
          const d = decodeFunctionData({ abi: A.erc20ReadAbi, data });
          return json({ result: encodeFunctionResult({ abi: A.erc20ReadAbi, functionName: "balanceOf", result: d.args[0].toLowerCase() === box.toLowerCase() ? (x.boxUsdg ?? LS_AMT) : 0n }) });
        }
      }
      return json({}, 404);
    };
  };
  const run = (answer = f.answer) => V.verifyLsRescue({ config: cfg, side: "buy", order: wire, wallet: R_ORDER.snUser, answer, rescueSeq: R_CUR, nowMs: R_NOW });
  try {
    serve();
    const got = await run();
    assert.deepEqual(got.calls, f.calls);
    assert.equal(door.length, 2, "two reads through the door");
    for (const b of door) assert.equal(proxyRefusal("robinhood", b), null, "the door serves both reads");
    const usdgRead = door.find((b) => b.params[0].to.toLowerCase() === B.USDG.toLowerCase());
    assert.equal(decodeFunctionData({ abi: A.erc20ReadAbi, data: usdgRead.params[0].data }).args[0].toLowerCase(), box.toLowerCase(), "the box is derived here from the saved order");
    serve({ receivers: [LS_OTHER] });
    await assert.rejects(run(), /receiver isn't on the Depository's whitelist.*Nothing was signed\./);
    serve({ boxUsdg: LS_AMT - 1n });
    await assert.rejects(run(), /more USDG than your buy box holds/);
    serve({ swap: { ...f.swap, created_date: new Date(LS_CREATED_MS + 1_000).toISOString() } });
    await assert.rejects(run(), /expiry isn't the swap's creation time plus 5 hours/);
    serve({ action: { ...f.action, to_address: LS_OTHER } });
    await assert.rejects(run(), /Layerswap's Depository/);
    serve({ whitelistDown: true });
    await assert.rejects(run(), /Couldn't read Layerswap's Depository whitelist on the stock chain.*Nothing was signed\./);
    globalThis.fetch = async () => new Response("{}", { status: 502 });
    await assert.rejects(run(), /Couldn't read the swap from Layerswap|Couldn't read/);
    await assert.rejects(V.verifyLsRescue({ config: cfg, side: "sell", order: wire, answer: f.answer, rescueSeq: R_CUR, nowMs: R_NOW }), /only a buy box's USDG/);
  } finally {
    globalThis.fetch = real;
  }
  // the Layerswap API and the read door are the only places it reads from
  const v = read("lib/client/stocksVerify.ts");
  assert.match(v, /lsSwap\(ls\.swapId\),\n\s*rhRead\(LS_DEPOSITORY_RH, encodeFunctionData\(\{ abi: depositoryAbi, functionName: "getWhitelistedAddresses" \}\)/);
  assert.match(v, /checkSellSwap\(p\.swap, p\.action, \{ snUser: order\.snUser, homeBox, lsDepository: p\.config\.lsDepository, receivers: p\.receivers, order: \{ lsId, lsReceiver, lsAmount \} \}\)/);
  assert.match(v, /rescueBody\(\{ kind: KIND_BUY, order, action: ACTION_LAYERSWAP, lsId, lsReceiver, lsAmount, lsExpiry, seq \}\)/);
});

test("rescue_ls (item 3): \"Rescue with Layerswap\" on both sides, not final, no row; the order shows its note and the rescue's record, unknown = \"-\"", async () => {
  const R = await import("../components/starknet/stocks/rescue.ts");
  for (const side of ["buy", "sell"]) {
    assert.ok((side === "buy" ? T.BUY_STATES : T.SELL_STATES).includes("rescue_ls"), side);
    const i = T.stateInfo(side, "rescue_ls");
    assert.deepEqual([i.title, i.final, i.tone], ["Rescue with Layerswap", false, "rescue"], side);
    assert.equal(i.title, B.stateLabel("rescue_ls"), "the server's label");
    assert.match(i.detail, /Layerswap sends it to your Starknet wallet as USDC/);
    assert.match(i.action.text, /swap id and the transaction/);
    assert.equal(T.showResult({ side, state: "rescue_ls", receipt: "0xabc" }), false, "no row");
    assert.equal(R.rescueOffer(side, "rescue_ls", 1, 2), "none", "the box is empty: no rescue to offer");
  }
  assert.ok(!B.ROW_STATES.has("rescue_ls") && !B.FINAL_STATES.has("rescue_ls"));
  const hist = [{ state: "confirmed" }, { state: "submitted" }, { state: "ls_pending" }, { state: "funded" }, { state: "expired" }, { state: "rescue_requested" }, { state: "rescue_ready" }, { state: "rescue_ls" }];
  const rows = (state, h = hist) => T.timelineRows({ side: "buy", state, history: h }).map((r) => `${r.state}:${r.status}`);
  assert.deepEqual(rows("rescue_ls").slice(-4), ["rescue_requested:done", "rescue_ready:done", "rescue_ls:now", "rescued:todo"]);
  assert.deepEqual(rows("rescued", [...hist, { state: "rescued" }]).slice(-4), ["rescue_requested:done", "rescue_ready:done", "rescue_ls:done", "rescued:done"]);
  const back = rows("refunded", [...hist, { state: "refunded" }]);
  assert.deepEqual(back.slice(-2), ["rescue_ls:done", "refunded:done"], "Layerswap refunded: sent on as S-USDG");
  assert.ok(!back.some((r) => r.startsWith("refunding") || r.startsWith("rescued")), back.join());
  assert.deepEqual(rows("rescued", hist.slice(0, 7).concat({ state: "rescued" })).slice(-3), ["rescue_requested:done", "rescue_ready:done", "rescued:done"], "a pay rescue never draws rescue_ls");
  // the record, normalised: unknown = null, the support page pinned
  const full = { tx: `0x${"c".repeat(64)}`, lsId: LS_ID, amount: "49900000", swapId: "rs1-0f3c2a9b", support: B.LS_SUPPORT_URL };
  const note = "The rescue deposited the box's USDG into your Layerswap swap: USDC is on its way to your Starknet wallet.";
  const o = API.normalizeOrder({ hash: `0x${"ab".repeat(32)}`, side: "buy", state: "rescue_ls", note, lsRescue: full, steps: [], showRow: false, receipt: null });
  assert.deepEqual(o.lsRescue, full);
  assert.equal(o.note, note);
  assert.equal(API.normalizeOrder({ state: "rescue_ls" }).lsRescue, null);
  const junk = API.normalizeOrder({ state: "rescue_ls", lsRescue: { tx: "nope", lsId: 5, amount: "0.5", swapId: "", support: "https://example.com/help" } }).lsRescue;
  assert.deepEqual(junk, { tx: null, lsId: null, amount: null, swapId: null, support: null }, "nothing made up, no foreign link");
  assert.deepEqual(R.lsRescueView(o.lsRescue), { tx: full.tx, lsId: LS_ID, amount: "49.9 USDG", swapId: "rs1-0f3c2a9b", support: B.LS_SUPPORT_URL });
  assert.deepEqual(R.lsRescueView(junk), { tx: "-", lsId: "-", amount: "-", swapId: "-", support: null }, "unknown shows \"-\", never 0");
  assert.equal(R.lsRescueView(null), null);
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /const ls = lsRescueView\(order\.lsRescue\);/);
  for (const re of [/<CopyField label="Layerswap swap id" value=\{ls\.swapId\} \/>/, /<CopyField label="Deposit id" value=\{ls\.lsId\} \/>/, /<CopyField label="Deposit transaction" value=\{ls\.tx\} \/>/, /\{ls\.support && <SupportLink href=\{ls\.support\} \/>\}/, /Amount: <span className="num text-fg">\{ls\.amount\}<\/span>/]) assert.match(st, re);
  assert.match(st, /\) : order\.note \? <p className="mt-1 text-mut" data-testid="sn-stocks-b-note">\{order\.note\}<\/p> : null\}/, "the note shows as it is");
  assert.doesNotMatch(st, /https?:\/\/layerswap/i, "the support link comes from LS_SUPPORT_URL only");
  assert.match(read("components/starknet/stocks/MyOrders.tsx"), /const info = stateInfo\(o\.side, o\.state, rescueActionOf\(o\)\);/);
});

test("Rescue ready (item 4): the words follow rescue.action: 1 pays the Robinhood Chain address you named, 2 goes through Layerswap to your Starknet wallet", () => {
  const ready = (a) => T.stateInfo("buy", "rescue_ready", a).detail;
  assert.match(ready(B.ACTION_PAY_TO_EVM), /pays only the EVM address you named/);
  assert.match(ready(B.ACTION_LAYERSWAP), /sends your USDG to your Starknet wallet through Layerswap, as USDC/);
  assert.doesNotMatch(ready(B.ACTION_LAYERSWAP), /EVM address/);
  assert.doesNotMatch(ready(null), /EVM address|Layerswap/, "no action on record: names no destination");
  assert.equal(T.stateInfo("buy", "rescue_ready").detail, ready(B.ACTION_PAY_TO_EVM), "left out: the pay rescue, as before");
  assert.equal(T.stateInfo("sell", "rescue_ready", B.ACTION_LAYERSWAP).detail, ready(B.ACTION_LAYERSWAP));
  for (const a of [B.ACTION_PAY_TO_EVM, B.ACTION_LAYERSWAP, null]) assert.match(T.stateInfo("buy", "rescue_ready", a).action.text, /^STARKPad completes the rescue for you once it's ready/);
  assert.match(T.stateInfo("buy", "rescued", B.ACTION_LAYERSWAP).detail, /Layerswap swap, which pays your Starknet wallet in USDC/);
  assert.match(T.stateInfo("buy", "rescued", B.ACTION_PAY_TO_EVM).detail, /EVM address/);
  assert.equal(T.rescueActionOf({ rescue: { action: 2 } }), 2);
  assert.equal(T.rescueActionOf({ rescue: { action: 1 } }), 1);
  assert.equal(T.rescueActionOf({ rescue: { action: 1 }, lsRescue: { tx: null } }), 2, "a Layerswap rescue that ran wins");
  assert.equal(T.rescueActionOf({ rescue: null }), null);
  assert.equal(T.rescueActionOf({}), null);
  for (const w of Object.values(T.RESCUE_READY_DETAIL)) assert.doesNotMatch(w, /[–—]|unipad|launchy/i);
  assert.match(read("components/starknet/stocks/StatusTimeline.tsx"), /const info = stateInfo\(order\.side, order\.state, rescueActionOf\(order\)\);/);
});

// ───────────────────────────── the new files ─────────────────────────────

const NEW_FILES = (() => {
  const out = ["lib/client/stocksApi.ts", "lib/client/stocksVerify.ts", "lib/server/starknet/sStocksBacked.ts", "app/(site)/starknet/stocks/page.tsx", "app/(site)/starknet/stocks/backed/page.tsx"];
  const dir = new URL("../components/starknet/stocks/", import.meta.url);
  for (const f of readdirSync(dir)) if (statSync(new URL(f, dir)).isFile()) out.push(`components/starknet/stocks/${f}`);
  return out;
})();

test("new files: STARKPad only (no other brand, no off-site link), no emoji, no en or em dashes", () => {
  assert.ok(NEW_FILES.length >= 13, NEW_FILES.join());
  for (const f of NEW_FILES) {
    const s = read(f);
    assert.doesNotMatch(s, /unipad|launchy/i, `${f}: no other brand`);
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u, `${f}: no emoji`);
    assert.doesNotMatch(s, /[–—]/, `${f}: no en/em dash`);
  }
});

test("new files: every t() literal is a dictionary key", () => {
  const keys = new Set(JSON.parse(read("lib/i18n/dict/keys.json")));
  const missing = [];
  for (const f of NEW_FILES) for (const m of read(f).matchAll(/\bt\("([^"]+)"/g)) if (!keys.has(m[1])) missing.push(`${f}: ${m[1]}`);
  assert.deepEqual(missing, []);
});

// ───────────────────────────── audit fixes (docs/audit/STOCKS_AUDIT_WEB.md) ─────────────────────────────

test("audit M3: an order whose floor is under the minimum on screen is shown again and not signed on the first click", () => {
  const U = "0x0777";
  // buy: the order's own floor = its floor rate on its guaranteed arrival
  const order = (minRate) => B.buyToWire({ snUser: U, stock: NVDA, minIn: 49_000_000n, minRate, keeperFee: 250_000n, feeBps: 0, deadline: 1_800_001_800n, salt: `0x${"01".repeat(32)}`, lane: 0 });
  const rate = (min) => (min * 10n ** 18n) / 48_750_000n + 1n; // 48.75 USDG goes into the swap
  const same = Q.signedFloor(BUY_Q, { side: "buy", order: order(rate(263000000000000000n)), quote: { expect: "265000000000000000", min: "263000000000000000" } });
  assert.equal(same.moved, false);
  const lower = Q.signedFloor(BUY_Q, { side: "buy", order: order(rate(257740000000000000n)), quote: { expect: "259700000000000000", min: "263000000000000000" } });
  assert.equal(lower.moved, true, "2% under what the page shows (the answer's own quote.min is not trusted: the order is)");
  assert.ok(BigInt(lower.quote.min) < 258_000_000_000_000_000n && BigInt(lower.quote.min) >= 257_740_000_000_000_000n, "the new minimum is the order's");
  assert.equal(lower.quote.expect, "259700000000000000");
  assert.equal(Q.quoteView(lower.quote).min, Q.quoteView({ ...BUY_Q, min: lower.quote.min }).min, "and it is what the page then prints");
  assert.equal(Q.signedFloor(BUY_Q, { side: "buy", order: order(rate(270000000000000000n)), quote: {} }).moved, false, "a better floor signs straight away");
  assert.equal(Q.signedFloor(BUY_Q, { side: "buy", order: { nope: 1 }, quote: {} }).moved, true, "unreadable = not signed");
  assert.equal(Q.signedFloor(BUY_Q, { side: "sell", order: order(rate(263000000000000000n)), quote: {} }).moved, true);
  // sell: Layerswap's quoted USDC minimum and what the order sends Layerswap
  const sell = (lsAmount) => B.sellToWire({ snUser: U, token: NVDA, amount: 10n ** 18n, minOut: 188_000_000n, keeperFee: 100_000n, feeBps: 25, deadline: 1_800_001_800n, lsId: `0x${"02".repeat(32)}`, lsReceiver: "0x00000000000000000000000000000000000000aa", lsAmount, lsAll: false, lsExpiry: 1_800_018_000n, salt: `0x${"03".repeat(32)}` });
  const SQ = { ...SELL_Q, lsAmount: "187500000" };
  assert.equal(Q.signedFloor(SQ, { side: "sell", order: sell(187_500_000n), quote: { expect: "188100000", min: "187000000" } }).moved, false);
  const down = Q.signedFloor(SQ, { side: "sell", order: sell(183_700_000n), quote: { expect: "184300000", min: "183200000" } });
  assert.equal(down.moved, true);
  assert.equal(down.quote.min, "183200000");
  assert.equal(Q.signedFloor(SQ, { side: "sell", order: sell(187_500_000n), quote: {} }).moved, true, "no minimum in the answer = not signed");
  // the trade box: the check sits between the confirm and the wallet, and a moved floor returns before anything is signed
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  const confirm = tb.indexOf("stocksConfirm({ side"), check = tb.indexOf("signedFloor(quote.q, answer)"), stop = tb.indexOf("if (!floor || floor.moved) {"), sign = tb.indexOf("executeStarknet(conn, v.calls)");
  assert.ok(confirm > 0 && check > confirm && stop > check && sign > stop);
  assert.match(tb.slice(stop, sign), /setQuote\(\{ q: floor\.quote \}\); asked\.current = \{ key, salt \};[\s\S]{0,200}Nothing was signed\.[\s\S]{0,40}return;/);
  assert.match(tb, /let salt = again \?\? randomSalt\(\);/, "the second click confirms the same order, not a new one");
  // 2026-12-14: only a FIRST ask retries a passing refusal (as a new order); a second click never changes the order
  assert.match(tb, /if \(again \|\| !\(e instanceof Error\) \|\| !TRANSIENT_QUOTE\.test\(e\.message\)\) throw e;[\s\S]{0,80}salt = randomSalt\(\);/);
});

test("audit H2 + L9: the hint is sent until the server has it; the wallet is not opened within 5 minutes of the deadline", async () => {
  const real = globalThis.fetch;
  const view = { hash: "0x1", side: "buy", ticker: "NVDA", state: "confirmed", history: [], receipts: {}, final: false };
  let calls = 0; const waits = [];
  try {
    globalThis.fetch = async () => (++calls < 4 ? new Response(JSON.stringify({ error: "busy" }), { status: calls === 2 ? 429 : 503 }) : new Response(JSON.stringify(view), { status: 200 }));
    const got = await API.stocksSubmittedSure("0x1", "0xabc", 6, async (ms) => { waits.push(ms); });
    assert.equal(got.hash, "0x1");
    assert.equal(calls, 4, "three failures, then it lands");
    assert.deepEqual(waits, [1_000, 2_000, 4_000]);
    calls = 0;
    globalThis.fetch = async () => (calls++, new Response(JSON.stringify({ error: "No such order." }), { status: 404 }));
    await assert.rejects(API.stocksSubmittedSure("0x1", "0xabc", 6, async () => {}), (e) => e.status === 404);
    assert.equal(calls, 1, "a refusal another try can't change is not repeated");
    calls = 0;
    globalThis.fetch = async () => (calls++, new Response(JSON.stringify({ error: "down" }), { status: 502 }));
    await assert.rejects(API.stocksSubmittedSure("0x1", "0xabc", 3, async () => {}));
    assert.equal(calls, 3, "and it does end");
  } finally { globalThis.fetch = real; }
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  assert.match(tb, /void stocksSubmittedSure\(answer\.hash, snTx\)/);
  assert.doesNotMatch(tb, /stocksSubmitted\(/);
  assert.match(tb, /const SIGN_MARGIN_MS = 5 \* 60_000;/);
  const margin = tb.indexOf("const left = Number(BigInt(answer.order.deadline)) * 1000 - SIGN_MARGIN_MS - Date.now();"), sign = tb.indexOf("executeStarknet(conn, v.calls)");
  assert.ok(margin > 0 && sign > margin);
  assert.match(tb.slice(margin, sign), /if \(!\(left > 0\)\) \{ toast\(\{ kind: "err", text: "This order is too close to its deadline: start again\. Nothing was signed\." \}\); return; \}/);
  assert.equal((tb.match(/executeStarknet\(/g) ?? []).length, 1);
});

// ───────────────────────────── audit 2026-12-11: the fee line, the delays, the venue ─────────────────────────────

test("STARKPad fee: the quote, the confirm sheet and the order page show the rate with its dollars, taken from the order being signed", () => {
  assert.equal(Q.PLATFORM_FEE_LABEL, "STARKPad fee");
  assert.equal(Q.platformFee({ feeBps: 50, feeUsdg: "246268" }), "0.5% ($0.2463)");
  assert.equal(Q.platformFee({ feeBps: 50 }), "0.5%", "an unknown amount leaves the rate alone");
  assert.equal(Q.platformFee({ feeBps: 0, feeUsdg: "0" }), "0% ($0.00)");
  assert.equal(Q.platformFee({}), "-");
  assert.equal(Q.platformFee(null), "-");
  assert.equal(Q.platformFee({ feeUsdg: "246268" }), "-", "dollars without a rate are not shown as a fee");
  assert.equal(Q.platformFee({}, 50), "0.5%");
  // the quote
  const q = { ...BUY_Q, feeBps: 50, costs: { ...BUY_Q.costs, feeBps: 50, feeUsdg: "246268" } };
  const line = Q.quoteView(q).lines.find((l) => l.key === "platform");
  assert.deepEqual({ label: line.label, value: line.value }, { label: "STARKPad fee", value: "0.5% ($0.2463)" });
  assert.doesNotMatch(line.hint, /UniPad|Launchy/);
  // the confirm sheet: the fee is the ORDER's (its feeBps and that rate at its floor fill), whatever the preview said
  const U = `0x${"1234".padStart(64, "0")}`;
  const bo = { snUser: U, stock: NVDA, minIn: 49_750_000n, minRate: (263000000000000000n * 10n ** 18n) / 49_253_732n + 1n, keeperFee: 250_000n, feeBps: 50, deadline: 1_800_001_800n, salt: `0x${"01".repeat(32)}`, lane: 0 };
  const signed = Q.signedFloor({ ...BUY_Q, costs: { ...BUY_Q.costs, feeBps: 0, feeUsdg: "1" } }, { side: "buy", order: B.buyToWire(bo), quote: { expect: "265000000000000000", min: "263000000000000000" } });
  assert.equal(signed.quote.feeBps, 50);
  assert.equal(signed.quote.costs.feeBps, 50);
  assert.equal(signed.quote.costs.feeUsdg, B.orderFeeUsdg("buy", bo).toString());
  assert.equal(signed.quote.costs.feeUsdg, "246268");
  assert.equal(Q.quoteView(signed.quote).lines.find((l) => l.key === "platform").value, "0.5% ($0.2463)");
  assert.equal(signed.quote.costs.layerswapUsd, BUY_Q.costs.layerswapUsd, "the other lines stay");
  const so = { snUser: U, token: NVDA, amount: 10n ** 18n, minOut: 188_000_000n, keeperFee: 100_000n, feeBps: 50, deadline: 1_800_001_800n, lsId: `0x${"02".repeat(32)}`, lsReceiver: "0x00000000000000000000000000000000000000aa",
    lsAmount: 186_960_000n, lsExpiry: 1_800_018_000n, lsAll: false, salt: `0x${"03".repeat(32)}`, lane: 0 };
  const ss = Q.signedFloor({ ...SELL_Q, lsAmount: "186960000" }, { side: "sell", order: B.sellToWire(so), quote: { expect: "188100000", min: "187000000" } });
  assert.equal(ss.quote.costs.feeUsdg, "940000", "0.5% of the sale's floor proceeds");
  assert.equal(Q.quoteView(ss.quote).lines.find((l) => l.key === "platform").value, "0.5% ($0.94)");
  assert.deepEqual(Q.orderFeeCosts("sell", so), { feeBps: 50, feeUsdg: "940000" });
  // the trade box shows the order's own numbers before the wallet opens
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  const stop = tb.indexOf("if (!floor || floor.moved) {"), show = tb.indexOf("setQuote({ q: floor.quote });", stop + 200), sign = tb.indexOf("executeStarknet(conn, v.calls)");
  assert.ok(stop > 0 && show > stop && show < sign, "the sheet is set to the signed order before signing");
  // the order page
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /data-testid="sn-stocks-b-order-fee">\s*<span>\{PLATFORM_FEE_LABEL\}<\/span><span className="num text-fg\/90">\{platformFee\(order\.quote\?\.costs\)\}<\/span>/);
});

test("config gate: the fee falls back to 50 when the file has none, and a venue other than KyberSwap closes the tab (flag.ts and the parser agree)", () => {
  const fixtures = [{ ...FULL, feeBps: undefined }, { ...FULL, venues: { kyber: 1 } }, { ...FULL, venues: { kyber: 1, generic: null } }, { ...FULL, venues: { kyber: 1, generic: 2 } }, { ...FULL, venues: { kyber: 1, lifi: 7 } }, { ...FULL, venues: {} }];
  for (const [i, j] of fixtures.entries()) assert.equal(F.stocksBShown("1", j), G.stocksBGate("1", j).on, `fixture ${i}`);
  assert.equal(F.stocksBShown("1", fixtures[0]), true);
  assert.equal(F.stocksBShown("1", fixtures[2]), true);
  assert.equal(F.stocksBShown("1", fixtures[3]), false);
  assert.equal(F.stocksBShown("1", fixtures[4]), false);
  assert.equal(SHIPPED.feeBps, 50);
  assert.deepEqual(SHIPPED.venues, { kyber: 1 });
  assert.equal(F.stocksBShown("1", SHIPPED), true, "the shipped file is the deployed route: flag.ts and the parser agree on it");
  assert.equal(F.stocksBShown(undefined, SHIPPED), false, "and without the build flag the tab stays Soon");
});

test("rescue: the delay shown is the action's (12 hours to an address, 2 hours through Layerswap), and a pending request shows the chain's own time", () => {
  const RS = T; // (timeline.ts re-reads rescue words through stateInfo)
  assert.match(RS.stateInfo("buy", "expired").action.text, /STARKPad sends this refund for you\. If it doesn't within 24 hours of the deadline, anyone can start it\./);
  assert.match(RS.stateInfo("buy", "expired").action.text, /12 hours when it pays an EVM address, 2 hours through Layerswap/);
  assert.doesNotMatch(RS.stateInfo("sell", "rescue_requested").detail, /2-hour/);
  assert.match(RS.stateInfo("sell", "home_refunded").action.text, /STARKPad sends it on, and it can only pay you\. If it hasn't after 24 hours on public notice, anyone can\./);
  const a = API.normalizeRescue({ hash: "0x1", side: "buy", action: "pay", runsAfter: "1800045000", delayS: "43200", pending: true, pendingNotBefore: "1800040000" });
  assert.deepEqual({ delayS: a.delayS, pendingNotBefore: a.pendingNotBefore, runsAfter: a.runsAfter }, { delayS: 43_200, pendingNotBefore: 1_800_040_000, runsAfter: 1_800_045_000 });
  const none = API.normalizeRescue({ hash: "0x1", side: "buy", action: "layerswap" });
  assert.deepEqual({ delayS: none.delayS, pendingNotBefore: none.pendingNotBefore }, { delayS: null, pendingNotBefore: null }, "unknown stays unknown");
  assert.equal(API.normalizeRescue({ delayS: 0, pendingNotBefore: -1 }).delayS, null);
});

test("audit round 2 L-12 reproduction: the second click is compared too, and a preview with no minimum counts as moved", () => {
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  assert.ok(tb.includes("if (!floor || floor.moved) {"), "no '&& !again' bypass on the second click");
  assert.ok(!tb.includes("floor.moved && !again"));
  // the auditor's sequence: shown 100, first answer 98 (asked again, 98 now shown), second answer 90: asked again
  assert.equal(B.floorDropped(100_000n, 98_000n), true);
  assert.equal(B.floorDropped(98_000n, 90_000n), true, "the second answer, against what the first ask put on screen");
  assert.equal(B.floorDropped(98_000n, 98_000n), false, "unchanged: signs");
  assert.equal(B.floorDropped(null, 98_000n), true, "no minimum was shown: the signed one is shown first");
});

test("phase A (owner test, 2026-12-14): deployed json + server flag + stage unset = only allowlisted accounts quote or trade; the tab stays Soon for everyone else", async () => {
  // 1. the public switches stay off: no build flag here, so the tab row keeps Soon and the routes serve the home page
  assert.equal(F.STOCKS_B_ON, false);
  assert.equal(G.STOCKS_B_ON, false);
  assert.equal(G.STOCKS_B_PREVIEW_ON, false, "the owner preview is its own build flag, off by default");
  // 2. the preview: only its own flag "1", only while the public gate is off, only with a complete config
  assert.equal(G.stocksBPreview(undefined, undefined, SHIPPED), null);
  assert.equal(G.stocksBPreview("true", undefined, SHIPPED), null);
  assert.equal(G.stocksBPreview("1", "1", SHIPPED), null, "once public, the preview is moot");
  assert.equal(G.stocksBPreview("1", undefined, { ...SHIPPED, route: null }), null);
  assert.equal(G.stocksBPreview("1", undefined, SHIPPED)?.route, "0xa2E8647205A0A2123B514202F398E88A99E5970a");
  // 3. the page: the preview branch sits inside the gate-off branch, on STARKPad's own host only, home as its fallback
  const page = read("app/(site)/starknet/stocks/page.tsx");
  const off = page.slice(page.indexOf("if (!STOCKS_B_ON || !stocksBHost(host)) {"), page.indexOf("notFound();", page.indexOf("if (!STOCKS_B_ON || !stocksBHost(host)) {")));
  assert.match(off, /if \(STOCKS_B_PREVIEW_ON && stocksBHost\(host\)\) \{/);
  assert.match(off, /<StocksBOwnerPreview closed=\{[^}]+\}><StarknetHome \/><\/StocksBOwnerPreview>/);
  assert.equal(read("app/(site)/starknet/page.tsx").includes("PREVIEW"), false, "the /starknet tab row never reads the preview");
  // 4. the tab mounts only for a definite yes from the server for the connected wallet
  const op = read("components/starknet/stocks/OwnerPreview.tsx");
  const body = op.slice(op.indexOf("export const previewAllowed = ") + "export const previewAllowed = ".length, op.indexOf(";\n", op.indexOf("export const previewAllowed = ")));
  const allowed = new Function(`return ${body.replace(/\(address: string \| null \| undefined, access: StocksAccess \| null \| undefined\): boolean =>/, "(address, access) =>")}`)();
  assert.equal(allowed(null, { ok: true }), false);
  assert.equal(allowed("0x1", null), false);
  assert.equal(allowed("0x1", { ok: false, reason: "x" }), false);
  assert.equal(allowed("0x1", { ok: "true" }), false);
  assert.equal(allowed("0x1", { ok: true }), true);
  assert.match(op, /usePoll<StocksAccess>\(address \? stocksAccessUrl\(address\) : null/);
  // 5. the server: STOCK_ROUTE_B_STAGE unset = owner; only STOCK_ROUTE_B_OWNER_ACCOUNTS pass
  const SF = await import("../lib/starknet/stockRouteBSafety.ts");
  const GU = await import("../lib/server/starknet/stockRouteBGuard.ts");
  assert.equal(SF.parseStage(undefined), "owner");
  assert.equal(SF.parseStage(""), "owner");
  assert.equal(SF.parseStage("Public "), "public");
  const OWNER_TEST = "0x0123abc", OTHER = "0x0456def";
  const deps = { stage: () => SF.parseStage(undefined), allowlist: () => SF.parseAllowlist(`${OWNER_TEST}, junk`), balance: async () => 10n ** 30n, thresholdRaw: () => 1n };
  const h = { get: () => null }; // a local request (no Cloudflare headers, not production): the region passes
  assert.equal((await GU.routeBAccess(h, OWNER_TEST, deps)).ok, true, "the allowlisted test account may quote and trade");
  assert.equal((await GU.routeBAccess(h, "0x00123ABC", deps)).ok, true, "the same account, padded and upper case");
  const other = await GU.routeBAccess(h, OTHER, deps);
  assert.equal(other.ok, false, "a big holder who is not allowlisted is still refused at stage owner");
  assert.ok(other.reason);
  assert.equal((await GU.routeBAccess(h, null, deps)).ok, false, "no wallet: refused");
  await assert.rejects(GU.assertRouteBAccess(h, OTHER, {}, deps), (e) => e.status === 403);
  await GU.assertRouteBAccess(h, OWNER_TEST, {}, deps);
  // 6. the API asks for access before quoting or confirming anything
  const api = read("app/api/starknet/stock-route-b/route.ts");
  assert.match(api, /if \(a === "quote"\) \{\n\s+await assertRouteBAccess\(req\.headers, snUserOf\(body\?\.snUser\)\);/);
  assert.match(api, /if \(a === "confirm"\) \{\n\s+await assertRouteBAccess\(req\.headers, snUserOf\(body\?\.snUser\), \{ ack: body\?\.ack, needAck: true \}\);/);
});

test("logos: every listed stock has our own vector file, tried before any other site", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  const W = new URL("..", import.meta.url).pathname;
  const cfg = JSON.parse(readFileSync(W + "lib/starknet/stockRouteB.json", "utf8"));
  const L = readFileSync(W + "components/starknet/stocks/StockList.tsx", "utf8");
  const set = new Set(JSON.parse(/LOCAL_LOGOS = new Set\((\[[^\]]+\])\)/.exec(L)[1]));
  for (const k of Object.keys(cfg.stocks)) {
    assert.ok(set.has(k), `${k} is in LOCAL_LOGOS`);
    assert.ok(existsSync(W + `public/logos/stocks/${k}.svg`), `${k}.svg exists`);
    assert.match(readFileSync(W + `public/logos/stocks/${k}.svg`, "utf8"), /viewBox="0 0 18 18"/, `${k}.svg scales`);
  }
  assert.match(L, /\/logos\/stocks\/\$\{t\}\.svg`, \.\.\.stockLogoUrls/);
});

test("the trade box treats the server's passing price messages as passing (owner 2026-12-15: no error flash)", () => {
  const tb = read("components/starknet/stocks/TradeBox.tsx"), srv = read("lib/server/starknet/stockRouteB.ts");
  const rx = new RegExp(tb.match(/const TRANSIENT_QUOTE = \/(.+)\/i;/)[1], "i");
  const slow = srv.match(/const KYBER_SLOW = "([^"]+)";/)[1];
  assert.match(slow, rx);
  assert.doesNotMatch(slow, /kyber/i); // the route is never named to the trader
  for (const s of ["The trade couldn't be built just now: retrying.", "Layerswap's price moved: try again."]) assert.match(s, rx);
  // a pause that lasts minutes is said, not retried silently
  assert.doesNotMatch("Stock buys are paused: the validators that deliver stocks to Starknet aren't up to date. Try again in a few minutes.", rx);
  assert.match(tb, /retries\.current < 6/);
  assert.match(tb, /setQuote\(\(was\) => \(passing && was\?\.q \? was : \{ why \}\)\);/);
});

test("an order this browser already signed never reads Waiting for your signature (owner 2026-12-15, a sale)", () => {
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /export const signedView = \(o: OrderView, signed: boolean\): OrderView => \(signed && o\.state === "confirmed" \? \{ \.\.\.o, state: "submitted" \} : o\);/);
  assert.match(st, /const signed = !!savedOrders\(\)\.find\(\(x\) => x\.hash\.toLowerCase\(\) === hash\.toLowerCase\(\)\)\?\.snTx;/);
  assert.match(st, /<StatusTimeline order=\{signedView\(o, signed\)\} symbol=\{symbol\} \/>/);
});

test("an order on its normal path is drawn as three plain steps and a result (owner 2026-12-15: no backend steps)", async () => {
  const T = await import("../components/starknet/stocks/timeline.ts");
  const titles = (r) => r.map((x) => `${x.title}:${x.status}`);
  assert.deepEqual(titles(T.simpleRows({ side: "buy", state: "funded", history: [{ state: "confirmed", at: 1000 }, { state: "submitted", at: 6000 }, { state: "funded", at: 20000 }] })),
    ["Order sent:done", "Buying the stock:now", "Delivering to your wallet:todo", "Done:todo"]);
  const sold = T.simpleRows({ side: "sell", state: "delivered", history: [{ state: "confirmed", at: 1000 }, { state: "released", at: 11000 }, { state: "sold", at: 20000 }, { state: "delivered", at: 36000 }] });
  assert.deepEqual(titles(sold), ["Order sent:done", "Selling the stock:done", "Sending your USDC:done", "Done:done"]);
  assert.deepEqual(sold.map((x) => x.at), [11000, 20000, 36000, 36000]);
  assert.ok(sold.every((x) => !x.tx), "no transaction links on the plain rows");
  // off the normal path every step is shown
  assert.equal(T.simpleRows({ side: "buy", state: "refunding", history: [{ state: "confirmed", at: 1 }, { state: "expired", at: 2 }] }), null);
  assert.equal(T.simpleRows({ side: "sell", state: "ls_pending", history: [{ state: "confirmed", at: 1 }, { state: "ls_failed", at: 2 }] }), null);
  assert.equal(T.simpleInfo("sell", "returning"), null);
  for (const side of ["buy", "sell"]) for (const g of T.SIMPLE_STEPS[side]) assert.doesNotMatch(`${g.title} ${g.detail}`, /layerswap|hyperlane|kyber|validator|chain|robinhood/i);
  const st = read("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(st, /const rows = simpleRows\(like\) \?\? timelineRows\(like\);/);
});

test("the validators' status is said in plain words (owner 2026-12-15)", async () => {
  const src = read("components/starknet/stocks/StocksB.tsx");
  const body = src.slice(src.indexOf("export function validatorStatus"), src.indexOf("export function StocksBTab"));
  const laneShort = (s) => { const m = s?.match(/(\d+) of (\d+) /); return m ? `${m[1]}/${m[2]}` : "-"; };
  const validatorStatus = new Function("laneShort", `${body.replace("export function", "function").replace(/\(lanes\?: [^)]*\}\)/, "(lanes, ok)")}; return validatorStatus;`)(laneShort);
  const up = validatorStatus({ rhsn: "Signing: 4 of 4 validators are up to date.", snrh: "Signing: 3 of 3 validators are up to date." }, { rhsn: true, snrh: true });
  assert.deepEqual([up.in, up.out, up.behind, up.known, up.note], ["4/4", "3/3", false, true, ""]);
  const lag = validatorStatus({ rhsn: "Held: only 2 of 4 to-Starknet validators have signed the latest messages (3 are needed).", snrh: "Signing: 3 of 3 validators are up to date." }, { rhsn: false, snrh: true });
  assert.equal(lag.in, "2/4"); assert.equal(lag.behind, true); assert.match(lag.note, /^Buys and sales wait while the bridge validators catch up/);
  assert.match(validatorStatus({}, { rhsn: true, snrh: false }).note, /^Sales wait/);
  const unk = validatorStatus(undefined, undefined);
  assert.deepEqual([unk.in, unk.out, unk.behind, unk.known], ["-", "-", false, false]);
  assert.match(src, /usePoll<StocksHealth>\(stocksHealthUrl\(\), \{ every: 15_000 \}\)/);
  assert.match(src, /data-testid="sn-stocks-b-validators"/);
});

test("validators behind is a calm wait in the trade box, never an error (owner 2026-12-15)", async () => {
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  const BRIDGE_WAIT = new RegExp(tb.match(/export const BRIDGE_WAIT = \/(.+)\/i;/)[1], "i");
  const guard = read("lib/server/starknet/stockRouteBGuard.ts");
  const texts = [...guard.matchAll(/"(Stock (?:buys|sales) are paused: [^"]+)"/g)].map((m) => m[1]);
  assert.equal(texts.length, 2);
  for (const t of texts) assert.match(t, BRIDGE_WAIT, "both of the server's validator refusals are a wait on the page");
  assert.doesNotMatch("Stock orders are paused: the keeper is away.", BRIDGE_WAIT);
  assert.match(tb, /if \(BRIDGE_WAIT\.test\(why\)\) \{ setQuote\(\(was\) => \(\{ wait: was\?\.wait \?\? Date\.now\(\) \}\)\); return; \}/);
  assert.match(tb, /data-testid="sn-stocks-b-bridge-wait"/);
  // the wait shows no price, so the button stays off: nothing can be signed while the bridge is behind
  assert.match(tb, /disabled=\{!live \|\| busy \|\| !ack \|\| !amount \|\| small \|\| short \|\| !view\}/);
  assert.match(tb, /now - sinceMs > BRIDGE_WAIT_LONG_MS/);
});
