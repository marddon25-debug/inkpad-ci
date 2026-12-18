// The Discover terminal board (components/starknet/TerminalBoard.tsx, owner 2026-12-06): one sortable table of every
// Starknet token (STARKPad launches + other pads), Trending by on-chain activity only, unknown = "-", quick buy prefills.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { boardRows, changeOver, trendScore, viewRows } = await import("../lib/starknet/boardRows.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NOW = 1_800_000_000;
const ext = (o) => ({ token: "0x1", name: "One", symbol: "ONE", logo: "", quoteSymbol: "STRK", mcapUsd: 10_000, volume24hUsd: 500, change24hPct: 12, holders: 40, trades24h: 30, createdAt: (NOW - 7200) * 1000, lastTradeAt: NOW - 60, spark: [], ...o });
const own = (o) => ({ token: "0x9", name: "Mine", symbol: "MINE", quoteSymbol: "STRK", createdAt: (NOW - 600) * 1000, live: { priceUsd: 0.00001, mcapUsd: 10_000, liquidityUsd: 170, soldPct: 3.2 }, ...o });
const F = { q: "", minLiq: 0, minVol: 0, maxAgeH: 0, hideNoLiq: false };

test("changeOver: last price vs the last point at/before the edge; too-short history is unknown", () => {
  const h = [[NOW - 4000, 1], [NOW - 3000, 2], [NOW - 100, 3]];
  assert.equal(changeOver(h, 3600, NOW), 200); // vs 1 (the point at -4000)
  assert.equal(changeOver(h, 300, NOW), 50); // vs 2
  assert.equal(changeOver(h, 21600, NOW), null); // nothing 6h old
  assert.equal(changeOver([], 300, NOW), null);
});

test("rows: STRK-pair USD price, other quotes and unpriced launches read '-', featured and sources tagged", () => {
  const rows = boardRows([ext({ spark: [[NOW - 500, 0.001], [NOW - 10, 0.002]] }), ext({ token: "0x2", quoteSymbol: "ZEC", spark: [[NOW - 10, 5]] }), ext({ token: "0x3" })],
    [own({}), own({ token: "0x8", live: { priceUsd: 1e-40, mcapUsd: 1e-31, liquidityUsd: 0, soldPct: 0 } })], ["0x0003"], 0.05, NOW);
  assert.equal(rows[0].priceUsd, 0.0001);
  assert.equal(rows[0].ch5m, 100);
  assert.equal(rows[1].priceUsd, null);
  assert.equal(rows[2].source, "featured");
  assert.equal(rows[0].source, "launchy");
  assert.equal(rows[0].liqUsd, null); // other pads don't publish liquidity
  const mine = rows.find((r) => r.token === "0x9");
  assert.deepEqual([mine.source, mine.liqUsd, mine.soldPct, mine.lpLocked], ["starkpad", 170, 3.2, true]);
  const dust = rows.find((r) => r.token === "0x8");
  assert.deepEqual([dust.mcapUsd, dust.priceUsd, dust.liqUsd], [null, null, null]);
});

test("server: 1h/6h from the full history (the spark keeps only 40 points)", () => {
  const src = read("lib/server/starknet/external.ts");
  assert.match(src, /spark: hist\.slice\(-40\), ch1h: changeOver\(hist, 3600\), ch6h: changeOver\(hist, 21600\)/);
  const r = boardRows([ext({ ch1h: 7, ch6h: null, spark: [[NOW - 10, 1]] })], [], [], 0.05, NOW)[0];
  assert.deepEqual([r.ch1h, r.ch6h], [7, null]);
});

test("tabs, filters, sort: unknown sorts last both ways; trending is activity only", () => {
  const rows = boardRows([ext({ token: "0xa", volume24hUsd: 50_000, trades24h: 900 }), ext({ token: "0xb", volume24hUsd: 10, trades24h: 1, change24hPct: -5, createdAt: (NOW - 30 * 86400) * 1000 }), ext({ token: "0xc", volume24hUsd: null, change24hPct: null })], [own({})], [], 0.05, NOW);
  assert.equal(viewRows(rows, "trending", F, "trend", true, NOW * 1000)[0].token, "0xa");
  assert.ok(trendScore(rows[0], NOW) > trendScore(rows[1], NOW));
  assert.deepEqual(viewRows(rows, "starkpad", F, "age", true, NOW * 1000).map((r) => r.token), ["0x9"]);
  assert.ok(!viewRows(rows, "gainers", F, "ch24h", true, NOW * 1000).some((r) => r.token === "0xb" || r.token === "0xc"));
  assert.ok(!viewRows(rows, "new", F, "age", true, NOW * 1000).some((r) => r.token === "0xb"));
  for (const d of [true, false]) assert.equal(viewRows(rows, "volume", F, "vol", d, NOW * 1000).at(-1).token, "0x9"); // null volume last
  assert.deepEqual(viewRows(rows, "trending", { ...F, minLiq: 100 }, "trend", true, NOW * 1000).map((r) => r.token), ["0x9"]);
  assert.deepEqual(viewRows(rows, "trending", { ...F, q: "$mine" }, "trend", true, NOW * 1000).map((r) => r.token), ["0x9"]);
  assert.ok(!viewRows(rows, "trending", { ...F, hideNoLiq: true }, "trend", true, NOW * 1000).some((r) => r.token === "0xc"));
});

test("UI: table default, five tabs, labelled no-boost trending, virtualized, quick buy prefills the swap box, no Launchy on the featured banner", () => {
  const ui = read("components/starknet/TerminalBoard.tsx");
  assert.match(ui, /view: "table"/);
  assert.match(ui, /"Trending".*"New pairs".*"Top gainers".*"Top volume".*"STARKPad launches"/s);
  assert.match(ui, /No paid boosts\./);
  assert.match(ui, /rows\.slice\(first, last\)/);
  assert.match(ui, /\/terminal\/\$\{token\}\?chain=starknet&buy=\$\{amt\}/);
  const banner = ui.slice(ui.indexOf("function FeaturedBanner"), ui.indexOf("function Table"));
  assert.doesNotMatch(banner, /Launchy/);
  assert.doesNotMatch(ui, /×|toFixed\(up/); // no "0.92×" multiplier
  const term = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(term, /prefill=\{buyParam\}/);
  assert.match(read("components/starknet/SwapBox.tsx"), /setAmount\(side === "buy" && prefill && !prefilled\.current/);
  const page = read("app/(site)/starknet/page.tsx");
  // Discover opens on the market grid (owner 2026-12-07); its List view is this table
  assert.match(page, /tab === "board" && <><MarketGrid /);
  assert.match(read("components/starknet/MarketGrid.tsx"), /view === "list" \? <TerminalBoard data=\{data\} error=\{error\} q=\{qExt\} \/>/);
  assert.match(page, /Advanced tools[\s\S]*Multisend[\s\S]*STARKNET_TOOLS && [^\n]*Wallets[\s\S]*Orders/);
});

test("chart: one pair's fills (the main pool by volume), GT candles before our first fill; STARKPad badge on launches", async () => {
  const { mainPoolFills } = await import("../lib/starknet/chartMerge.ts");
  const f = [{ time: 1, priceUsd: 3.6e-5, valueUsd: 1000, pool: "A" }, { time: 2, priceUsd: 1.56e-5, valueUsd: 3, pool: "B" }, { time: 3, priceUsd: 3.7e-5, valueUsd: 5 }];
  assert.deepEqual(mainPoolFills(f).map((x) => x.time), [1, 3]);
  assert.match(read("lib/server/starknet/chart.ts"), /mainPoolFills\(fillsForQuote\(/);
  const term = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(term, /mainPoolFills\(fillsForQuote\(/);
  assert.doesNotMatch(term, /snGtQ/); // GT history merged on the server now (chart.ts gtWins)
  assert.match(read("components/starknet/TerminalBoard.tsx"), /<StarkpadBadge on=\{r\.source === "starkpad"\}/);
  assert.match(read("components/starknet/StarkpadBadge.tsx"), /title="Launched on STARKPad"/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /<StarkpadBadge on=\{!!d\.starknetLaunch\} size=\{40\}>/);
  assert.match(read("components/starknet/Portfolio.tsx"), /<StarkpadBadge on=\{!!h\.launched\}/);
  assert.match(read("components/starknet/curve/CurveBoard.tsx"), /<StarkpadBadge on size=\{36\}>/);
});

test("big fills: candles from the pool's price after the trade (GT's rule); the tape keeps the price paid", async () => {
  const { mergeFills } = await import("../lib/starknet/chartMerge.ts");
  // the 04:13:50 $1,663 buy: paid 5.45e-5 on average, left the pool at 6.20e-5 (GT's 15m close 6.137e-5)
  const c = mergeFills([], [{ time: 900, priceUsd: 4.7e-5, valueUsd: 5 }, { time: 1000, priceUsd: 5.45e-5, priceAfterUsd: 6.2e-5, valueUsd: 1663 }], 900);
  assert.equal(c[0].close, 6.2e-5);
  assert.match(read("lib/chartAdapters.ts"), /price: afterOrFill\(t\.priceUsd, t\.priceAfterUsd\)/); // within 4x of the fill (2026-12-07)
  const m = read("lib/server/starknet/market.ts");
  assert.match(m, /BigInt\(d\[16\]\) \+ \(BigInt\(d\[17\]\) << 128n\)/); // Swapped.sqrt_ratio_after (u256)
  assert.match(m, /priceAfterUsd: after/);
  assert.match(m, /was\.priceAfterUsd === undefined && x\.priceAfterUsd !== undefined/);
});

test("history: the server merges GeckoTerminal's main-pool candles (stored for good, throttled) wherever they reach; 1h back 29 days; dust wicks past 2x dropped", () => {
  const c = read("lib/server/starknet/chart.ts");
  assert.match(c, /gtWins\(out, gt, interval\)/);
  assert.match(c, /"1h": 29 \* 86400/);
  assert.match(c, /ekuboWicks\(top, bottom, b\.max \* u, b\.min \* u\)/);
  const g = read("lib/server/starknet/gtHistory.ts");
  assert.match(g, /starknet:gthist:v1:/);
  assert.match(g, /GAP_MS = 2_500/);
  assert.match(g, /if \(queued > 20 \|\| Date\.now\(\) < pausedUntil\) return Promise\.resolve\(null\)/);
  assert.match(g, /if \(r\?\.status === 429\) pausedUntil = Date\.now\(\) \+ 10 \* 60_000;/);
  // 4h / 1d rolled up from 1h where they lack buckets (Ekubo has no 1d interval)
  assert.match(c, /if \(tf === "4h" \|\| tf === "1d"\) \{/);
  assert.match(c, /export function fillFromFiner\(own: Candle\[\], finer: Candle\[\], step: number\)/);
});

test("trade side: fast quote then the exact dry run, 15 s cache, chip prefetch, estimate, timeout + Retry, slider, Buy/Sell toggle, cross-chain hidden, no sticky overlap", () => {
  const sb = read("components/starknet/SwapBox.tsx");
  assert.match(sb, /const QUOTE_TTL_MS = 15_000;/);
  assert.match(sb, /const QUOTE_TIMEOUT_MS = 8_000;/);
  assert.match(sb, /ask\(true\)\.then/); // the venues' quote first
  assert.match(sb, /ask\(false\)\.then/); // the dry run for the connected account
  assert.match(sb, /plan && planFull && planFor === address/); // only the dry run is signed
  assert.match(sb, /for \(const v of \["10", "50", "100"\]\)/);
  assert.match(sb, /≈ \{fmtAmount\(estimate\)\}/);
  assert.match(sb, />\{t\("Retry"\)\}<\/button>/);
  assert.doesNotMatch(sb, /Finding the best price…/);
  assert.match(sb, /data-swap-slider/);
  assert.match(sb, /data-swap-toggle/);
  assert.match(sb, /selling && crossOpen && \(/);
  assert.match(sb, /setTimeout\(quote, debounceMs\.current\)/); // 200 ms while typing, 0 for a size chip
  assert.match(sb, /const debounceMs = useRef\(200\);/);
  const term = read("app/(site)/terminal/[address]/page.tsx");
  // Market / Limit · TP/SL tabs in one card, first in the rail (owner: everything in view, no scrolling)
  assert.match(term, /<div id="trade" className="glass scroll-mt-24 p-4 sm:p-5" data-trade-tabs>/);
  assert.match(term, /\["market", "Market"\], \["orders", "Limit · TP\/SL"\]/);
  assert.ok(term.indexOf("data-trade-tabs") < term.indexOf("<MirrorCard"), "the trade card comes before the mirror card");
  assert.match(term, /markerLines=\{orderLines\.lines\} onLineMove=\{orderLines\.move\}/);
});

test("chart: order lines drag like pump.fun (pan/zoom off during the drag, drop price back to the form)", () => {
  const pc = read("components/PriceChart.tsx");
  assert.match(pc, /el\.addEventListener\("pointerdown", down, true\)/);
  assert.match(pc, /\{ handleScroll: false, handleScale: false \}/);
  assert.match(pc, /onLineMoveRef\.current\?\.\(d\.id, p \/ multRef\.current\)/);
  const oc = read("components/starknet/orders/SnOrdersCard.tsx");
  assert.match(oc, /useChartLinesPublisher\(token, "sn-orders", chartLines, onLineMove, onLineCancel\)/);
  // re-price (2026-12-06): ONE write on the server cancels the old order and places the moved one (it keeps its OCO
  // group), so the position is never unprotected and the old price can't fire after the move
  assert.match(oc, /await replaceSnOrder\(conn, address, x\.id, \{\n          token, symbol, side: x\.side/);
});

test("rpc: per-node caps, a refusing node benched 1.5 s, Alchemy's demo endpoint as the burst fallback", () => {
  const r = read("lib/server/starknet/rpc.ts");
  assert.match(r, /"https:\/\/starknet-rpc\.publicnode\.com": 4, "https:\/\/starknet-mainnet\.g\.alchemy\.com\/starknet\/version\/rpc\/v0_10\/demo": 12/);
  assert.match(r, /const BENCH_MS = 1_500;/);
  assert.match(r, /url = nodeOrder\(nodes\)\.find\(\(u\) => !tried\.has\(u\)\)/); // picked once the slot is granted
  assert.match(r, /if \(r\.status === 429\) \(limited = true\), bench\(url\);/);
});

test("chart speed: built charts persisted + served stale at any age, siblings warmed one at a time", () => {
  const c = read("lib/server/starknet/chart.ts");
  assert.match(c, /const STORE = \(k: string\) => `starknet:chart:v2:\$\{k\}`;/);
  assert.match(c, /if \(!partial\) persist\(k, out\);/);
  assert.match(c, /if \(hit && hit\.v\.length\) \{/);
  assert.match(c, /if \(warm\) warmSiblings\(token, tf\);/);
  assert.match(c, /await starknetCandles\(token, t, false\)/);
});

test("OKX on Starknet: found as window.okxwallet.starknet too; an old-API wallet falls back to enable()", () => {
  const w = read("lib/client/communityWallets.ts");
  assert.match(w, /\.okxwallet\?\.starknet;/);
  assert.match(w, /id: "inj:okxwallet\.starknet", name: "OKX Wallet"/);
  assert.match(w, /\.catch\(\(e\) => \{ if \(silent \|\| !o\.enable\) throw e; return null; \}\)/);
  assert.doesNotMatch(read("lib/server/starknet/aggregator.ts"), /"https:\/\/api\.cartridge\.gg/);
  assert.match(read("instrumentation.ts"), /bootQuoteWarm\(\);/);
});
