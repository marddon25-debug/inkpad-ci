// STARKPad's dense market list (Discover's default view): presets, the facts line, paging, and the wiring pins.
// Run: node --experimental-strip-types --test scripts/starknet-market-list.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const L = await import("../lib/starknet/marketList.ts");
const read = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), "utf8");
const FMT = { usd: (n) => `$${n}`, count: (n) => String(n), age: () => "2d" };
const item = (o = {}) => ({ symbol: "ABC", quoteSymbol: "STRK", createdAt: 1, starkpad: false, kind: null, status: "pool", curvePct: null, vetted: false, volUsd: null, holders: null, ...o });

test("presets: five tabs that only set the toolbar's status and sort; a custom mix names no tab", () => {
  assert.deepEqual(L.MARKET_PRESETS.map((p) => p.label), ["Trending", "New", "Top", "Graduating", "Vetted"]);
  for (const p of L.MARKET_PRESETS) assert.equal(L.presetOf(p.status, p.sort), p.k, p.k);
  assert.equal(L.presetOf("all", "trending"), "trending");
  assert.equal(L.presetOf("pool", "vol"), null);
  assert.equal(L.presetOf("all", "ch24h"), null);
  assert.match(L.MARKET_PRESETS[0].hint, /no paid boosts/);
});

test("graduating: closest to graduation first, unknown progress last, ties keep their order", () => {
  const out = L.graduatingOrder([{ id: "a", curvePct: 10 }, { id: "b", curvePct: null }, { id: "c", curvePct: 80 }, { id: "d", curvePct: 10 }, { id: "e", curvePct: null }]);
  assert.deepEqual(out.map((x) => x.id), ["c", "a", "d", "b", "e"]);
  assert.deepEqual(L.graduatingOrder([]), []);
});

test("facts line: pair, age, what it is, volume, holders; unknown parts are left out, nothing known reads \"-\"", () => {
  assert.equal(L.factsLine(item({ starkpad: true, volUsd: 1200, holders: 312 }), FMT), "$ABC / STRK · 2d · STARKPad launch · Vol $1200 · 312 holders");
  assert.equal(L.factsLine(item({ starkpad: true, volUsd: 1200, holders: 312 }), FMT, false), "$ABC / STRK · 2d · STARKPad launch");
  assert.equal(L.factsLine(item({ starkpad: true, kind: "utility", status: "curve", curvePct: 12.34, vetted: true }), FMT), "$ABC / STRK · 2d · STARKPad utility launch · Curve 12% · Vetted");
  assert.equal(L.factsLine(item({ status: "curve", curvePct: 4.56 }), FMT), "$ABC / STRK · 2d · Curve 4.6%");
  assert.equal(L.factsLine(item({ status: "curve" }), FMT), "$ABC / STRK · 2d · Bonding curve");
  assert.equal(L.factsLine(item({ holders: 1, volUsd: 0 }), FMT), "$ABC / STRK · 2d · Vol $0 · 1 holder");
  assert.equal(L.factsLine(item({ quoteSymbol: "", createdAt: 0 }), FMT), "$ABC");
  assert.equal(L.factsLine(item({ symbol: "", quoteSymbol: "", createdAt: 0 }), FMT), "-");
  assert.equal(L.factsLine(item({ createdAt: 5 }), { ...FMT, age: () => "-" }), "$ABC / STRK", "an unknown age adds nothing");
  for (const s of [L.factsLine(item({ starkpad: true, volUsd: 1, holders: 2 }), FMT)]) { assert.doesNotMatch(s, /—|–/); assert.doesNotMatch(s, /\p{Extended_Pictographic}/u); assert.doesNotMatch(s, /LP locked/i, "no lock claim the row cannot prove"); }
});

test("pages: 25 rows, clamped, \"26-50 of 312\"; empty reads \"-\"", () => {
  assert.equal(L.LIST_PAGE, 25);
  assert.deepEqual(L.listPage(312, 1), { page: 1, pages: 13, from: 26, to: 50, total: 312 });
  assert.deepEqual(L.listPage(312, 99), { page: 12, pages: 13, from: 301, to: 312, total: 312 });
  assert.deepEqual(L.listPage(312, -3), { page: 0, pages: 13, from: 1, to: 25, total: 312 });
  assert.deepEqual(L.listPage(0, 0), { page: 0, pages: 1, from: 0, to: 0, total: 0 });
  assert.deepEqual(L.listPage(25, 0), { page: 0, pages: 1, from: 1, to: 25, total: 25 });
  assert.equal(L.listRange(L.listPage(312, 1)), "26-50 of 312");
  assert.equal(L.listRange(L.listPage(0, 0)), "-");
  assert.ok(L.LIST_ROW_TOUCH_PX >= 44 && L.LIST_ROW_PX >= 44);
});

test("UI: cards are the default layout (owner 2026-12-08), rows and the table stay; fixed-height rows, whole row a link, 44 px targets, windowed", () => {
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.match(grid, /const \[dense, setDense\] = useState\(false\);/, "cards by default; a chosen List is remembered");
  assert.match(grid, /localStorage\.setItem\(LAYOUT_KEY, rows \? "rows" : "cards"\)/, "the layout is remembered");
  assert.match(grid, /const rowsOn = dense && preview === undefined;/, "the Launch tab's preview keeps its cards");
  assert.match(grid, /rowsOn \? list\.slice\(pager\.page \* LIST_PAGE, \(pager\.page \+ 1\) \* LIST_PAGE\) : list\.slice\(0, preview \?\? shown\)/, "only the shown page is rendered and live-priced");
  assert.match(grid, /onClick=\{\(\) => \{ setStatus\(p\.status\); setSort\(p\.sort\); \}\} data-market-preset=\{p\.k\}/);
  assert.match(grid, /setShown\(GRID_PAGE\); setPg\(0\);/, "a new filter starts at page one");
  for (const b of ["rows", "cards", "table"]) assert.ok(grid.includes(`data-view-btn="${b}"`), b);
  assert.match(grid, /<MarketList page=\{page\} pager=\{pager\} onPage=\{setPg\}/);

  const ui = read("components/starknet/MarketList.tsx");
  assert.match(ui, /const ROW_H = "h-\[60px\] \[@media\(pointer:coarse\)\]:h-\[68px\]";/, "fixed heights: a tick never moves a row");
  assert.match(ui, /<Link prefetch=\{false\} href=\{href\(i\.token\)\}[\s\S]{0,200}className=\{clsx\("flex h-full min-w-0 items-center/, "the whole row is the link");
  assert.match(ui, /\[@media\(pointer:coarse\)\]:h-11 \[@media\(pointer:coarse\)\]:w-11/, "the star is a 44 px target on touch");
  assert.match(ui, /\[@media\(pointer:coarse\)\]:min-h-\[44px\]/, "pager buttons");
  assert.match(ui, /data-market-facts dir="ltr">\{factsLine\(i, FMT, true\)\}/);
  assert.match(ui, /data-sp-trade=\{trade\}/, "a landed trade tints the row (opacity only)");
  // calm pass: one panel with hairlines (no box per row), the price line from lg up only
  assert.match(ui, /<ul className="divide-y divide-white\/\[0\.05\] rounded-2xl border border-white\/\[0\.06\] bg-white\/\[0\.015\]" data-market-rows>/);
  assert.match(ui, /const SPARK_COL = "hidden w-\[96px\] shrink-0 lg:block";/);
  assert.match(ui, /<SparkArea pts=\{spark\} tone=\{sparkTone\(ch\)\} fill=\{false\}/);
  assert.match(ui, /<span className=\{SPARK_COL\}><SparkArea [^\n]* className="h-7" \/><\/span>/, "the column wraps the line: the svg is w-full and would fill the row");
  assert.doesNotMatch(ui, /<SparkArea [^\n]*SPARK_COL/, "never the column class on the svg itself");
  assert.match(ui, /prefers-reduced-motion: reduce/);
  assert.match(ui, /<LookalikePill r=\{r\} \/>\s*(?:<EcosystemPill token=\{i\.token\} \/>\s*)?<LockPill lock=\{i\.lpLock\} \/>/, "the safety flags stay on the row (the Ecosystem tag may sit between, owner 2026-12-12)");
  assert.doesNotMatch(ui, /w-\[\d{3,}px\]/, "no fixed width a 320 px screen cannot hold");
  for (const s of [ui, read("lib/starknet/marketList.ts")]) { assert.doesNotMatch(s, /\p{Extended_Pictographic}/u); assert.doesNotMatch(s, /Pad|Launchy/i); }
});
