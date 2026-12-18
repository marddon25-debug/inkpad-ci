// STARKPad Discover (market grid, trending bar, table): the 2026-12-10 review's reproduced bugs, kept as regression tests.
//   11  "Big buy" landed on a SELL: the poll diff called any $500+ volume rise a big buy, even when the live tick had already
//       laid the sell's lower market cap over the card. Now a big buy needs the price to rise, and the stream's own trade
//       (side + USD size, lib/client/snLivePrices.ts) decides when one is showing.
//   12  lists jumped under the pointer: the grid re-sorted every poll, the trending bar re-ranked while paused, the table
//       scrolled to the top whenever its row count changed.
//   13  the table's height observer never attached (set up during the skeleton render); phones flashed the 1,100 px table.
//   14  reduced motion still ran the big-buy pulse and glow.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const G = await import("../lib/starknet/marketGrid.ts");
const L = await import("../lib/starknet/liveApply.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
/** The grid and its cards (the featured card may live in its own file). */
const gridUi = () => { let fc = ""; try { fc = read("components/starknet/FeaturedCard.tsx"); } catch { /* not split out */ } return read("components/starknet/MarketGrid.tsx") + "\n" + fc; };

const T = "0x0123";
const item = (o) => ({ token: T, symbol: "X", name: "X", quoteSymbol: "STRK", starkpad: false, source: "launchy", mcapUsd: 50_000, ch24h: 0, volUsd: 1_000, txns: 10, holders: null, createdAt: 0, lastTradeAt: 1_000, status: "pool", curvePct: null, athPct: null, athMcapUsd: null, vetted: false, kind: null, ...o });
const snap = (items) => new Map(items.map((i) => [G.tokenKey(i.token), G.flashSnap(i)]));

test("11 a $700 SELL never shows 'Big buy' once the poll catches up with the live tick", () => {
  const p1 = [item({})];
  const tick = { t: T, p: 1, m: 49_000, c: -2, at: 1_010 };
  const afterTick = L.applyTicks(p1, () => tick);
  assert.equal(G.flashDiff(snap(p1), afterTick).get(G.tokenKey(T)), "sell");
  // poll #2: volume +700, one more trade, the same market cap the tick already laid over
  const p2 = L.applyTicks([item({ mcapUsd: 49_000, volUsd: 1_700, txns: 11, lastTradeAt: 1_010 })], () => tick);
  assert.notEqual(G.flashDiff(snap(afterTick), p2).get(G.tokenKey(T)), "big");
});

test("11 unknown or unchanged market cap: a volume rise alone is no buy; a real big buy still is", () => {
  const a = [item({ mcapUsd: null })], b = [item({ mcapUsd: null, volUsd: 1_600, txns: 11, lastTradeAt: 1_020 })];
  assert.equal(G.flashDiff(snap(a), b).get(G.tokenKey(T)), undefined);
  const c = [item({ volUsd: 1_800, txns: 11, mcapUsd: 51_000 })];
  assert.equal(G.flashDiff(snap([item({})]), c).get(G.tokenKey(T)), "big");
  const d = [item({ volUsd: 1_100, txns: 11, mcapUsd: 50_500 })];
  assert.equal(G.flashDiff(snap([item({})]), d).get(G.tokenKey(T)), "buy");
});

test("11 the stream's own trade decides the chip while it shows: a sell never, a $500+ buy always", () => {
  assert.equal(G.bigOf("big", "sell-1", 0), undefined, "a sell landing: no big-buy chip");
  assert.equal(G.bigOf(undefined, "buy-0", 700), "big");
  assert.equal(G.bigOf(undefined, "buy-1", 120), undefined);
  assert.equal(G.bigOf("big", "buy-1", 120), "big", "an earlier big buy keeps its 3 s");
  assert.equal(G.bigOf("big", "", 0), "big", "no stream trade: the poll's call");
  assert.equal(G.bigOf("buy", "", 0), "buy");
  const ui = gridUi();
  assert.equal((ui.match(/const flash = bigOf\(polled, trade, useSnBuyAmount\(\)\(i\.token\)\);/g) ?? []).length, 2, "featured + grid cards");
  assert.match(read("components/starknet/MarketList.tsx"), /bigOf\(/, "list rows");
});

test("12 holdOrder: the previous order kept (fresh data), new tokens after it, nothing dropped under the pointer", () => {
  const a = [{ token: "0x1", v: 1 }, { token: "0x2", v: 2 }, { token: "0x3", v: 3 }];
  const next = [{ token: "0x3", v: 30 }, { token: "0x4", v: 40 }, { token: "0x01", v: 10 }];
  assert.deepEqual(G.holdOrder(a, next), [{ token: "0x01", v: 10 }, { token: "0x2", v: 2 }, { token: "0x3", v: 30 }, { token: "0x4", v: 40 }]);
  assert.equal(G.holdOrder(null, next), next);
  assert.deepEqual(G.holdOrder([], next), next);
});

test("12 the grid holds its order while the pointer is inside; the trending bar freezes while paused; the table keeps its scroll", () => {
  const ui = read("components/starknet/MarketGrid.tsx");
  assert.match(ui, /onPointerEnter=\{\(\) => setHover\(true\)\} onPointerLeave=\{\(\) => setHover\(false\)\}/);
  assert.match(ui, /hover && held\.current && held\.current\.key === fkey \? holdOrder\(held\.current\.list, fresh\) : fresh/);
  const bar = read("components/starknet/StarkpadTrendingBar.tsx");
  assert.match(bar, /const paused = held \|\| hover \|\| focused;/);
  assert.match(bar, /paused && frozen\.current \? holdOrder\(frozen\.current, fresh\)\.slice\(0, Math\.max\(TRENDING_TOP, frozen\.current\.length\)\) : fresh/);
  assert.match(bar, /onPointerEnter=\{\(\) => setHover\(true\)\} onPointerLeave=\{\(\) => setHover\(false\)\} onFocus=\{\(\) => setFocused\(true\)\} onBlur=/);
  assert.match(bar, /onTouchStart=\{\(\) => touch\(true\)\} onTouchEnd=\{\(\) => touch\(false\)\}/, "touch still pauses");
  const tb = read("components/starknet/TerminalBoard.tsx");
  assert.match(tb, /useEffect\(\(\) => \{ box\.current\?\.scrollTo\(\{ top: 0 \}\); setTop\(0\); \}, \[sort, desc\]\);/, "a new sort scrolls up; a new row does not");
});

test("13 the table measures its box once it exists (callback ref), and a phone starts on the phone list", () => {
  const tb = read("components/starknet/TerminalBoard.tsx");
  const table = tb.slice(tb.indexOf("function Table("), tb.indexOf("function MobileRow("));
  assert.equal((table.match(/ref=\{setBox\}/g) ?? []).length, 2, "the phone list and the table");
  assert.match(table, /const setBox = useCallback\(\(el: HTMLDivElement \| null\) => \{/);
  assert.match(table, /new ResizeObserver\(/);
  assert.doesNotMatch(table, /ref=\{box\}/);
  assert.match(tb, /useState\(\(\) => typeof window !== "undefined" && window\.matchMedia\("\(max-width: 767px\)"\)\.matches\)/);
});

test("14 reduced motion: no big-buy pulse or glow (one soft fade at most)", () => {
  const css = read("app/globals.css");
  const blk = css.slice(css.indexOf("[data-sp-flash] { animation: none !important; }") - 60, css.indexOf("/* Every landed trade"));
  assert.match(blk, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-sp-flash\] \{ animation: none !important; \}\s*\[data-sp-flash\]::after \{ animation: sp-trade-soft-a 1s ease-out !important; \}/);
  assert.match(blk, /\[data-sp-flash="big"\]::after, \[data-sp-flash="buy"\]::after \{ box-shadow: inset 0 0 0 1\.5px rgba\(62, 224, 143, 0\.6\); \}/, "no outer glow");
});
