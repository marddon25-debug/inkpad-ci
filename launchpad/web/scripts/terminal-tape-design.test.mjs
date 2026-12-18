// The terminal Trades table's design (owner 2026-12-09: "trades needs to be designed better"; standing taste: "don't
// make identical designs but make it look better and easy on eyes"). A calm tape with clear columns:
//   - rows on the neutral surface, the side read from a 2px edge bar, a Buy / Sell pill and the USD colour;
//   - a faint size bar behind the USD value (square-root scale against the largest trade listed);
//   - fixed columns Time, Type, USD, amount, Price, Maker, Tx, spread evenly; Price and the amount hidden on a phone;
//   - a short age ("8m") with the full date and time in its title; own trades marked "You" with a soft wash.
// The table is markup in app/(site)/terminal/[address]/page.tsx, its row rules are the tr.tp-* lines of
// app/globals.css, its pure rules live in lib/tapeRow.ts. Nothing here could be seen rendered when it was written, so
// the layout is pinned as arithmetic (fits a 375px phone, even gaps on a desktop) rather than by eye.
//   node --experimental-strip-types --test scripts/terminal-tape-design.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const R = await import("../lib/tapeRow.ts");
const F = await import("../lib/format.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const page = read("app/(site)/terminal/[address]/page.tsx");
const css = read("app/globals.css");

// the trades table (its <table> to its </table>), its header and its one row template
const at = page.indexOf("data-tape-table");
assert.ok(at > 0 && page.indexOf("data-tape-table", at + 1) < 0, "one trades table");
const table = page.slice(page.lastIndexOf("<table", at), page.indexOf("</table>", at));
const head = table.slice(table.indexOf("<thead>"), table.indexOf("</thead>"));
const rowAt = table.indexOf("<tr key={rowKey(t)}");
const row = table.slice(rowAt, table.indexOf("</tr>", rowAt));
const rowTag = row.slice(0, row.indexOf("<td"));
const ths = [...head.matchAll(/<th className="([^"]*)"/g)].map((m) => m[1]);
const tds = [...row.matchAll(/<td className=(?:\{clsx\()?"([^"]*)"/g)].map((m) => m[1]);
const has = (cls, name) => cls.split(/\s+/).includes(name);
// every CSS rule on a tape row (one rule per line in the tp- block)
const tapeCss = css.split("\n").filter((l) => l.startsWith("tr.tp-"));

test("rows sit on the neutral surface: no rule and no class tints a buy or sell row", () => {
  assert.ok(tapeCss.length >= 10, "the tape rules are still one per line under tr.tp-");
  for (const l of tapeCss.filter((x) => /tp-(buy|sell|big)/.test(x.slice(0, x.indexOf("{"))))) {
    const selectors = l.slice(0, l.indexOf("{")).split(",").map((s) => s.trim());
    for (const s of selectors) assert.match(s, /^tr\.tp-(buy|sell|big) > td:first-child(::before)?$/, `a side rule may only touch the edge bar: ${s}`);
  }
  // owner 2026-12-09: "make each trade round shaped, a modern one ... with trade highlight, green or red": each row is a
  // rounded pill with a gap around it, softly washed in its side's colour (tokens only, scoped to the tape's table)
  assert.match(css, /table\[data-tape-table\] \{ border-collapse: separate; border-spacing: 0 5px; \}/);
  assert.match(css, /table\[data-tape-table\] tr\.tp-buy > td \{ @apply bg-up\/\[0\.07\]; \}/);
  assert.match(css, /table\[data-tape-table\] tr\.tp-sell > td \{ @apply bg-down\/\[0\.07\]; \}/);
  assert.match(css, /td:first-child \{ border-start-start-radius: 12px; border-end-start-radius: 12px; \}/);
  assert.match(css, /td:last-child \{ border-start-end-radius: 12px; border-end-end-radius: 12px; \}/);
  assert.doesNotMatch(rowTag, /\bbg-(up|down)\b/, "the row itself carries no side background");
  // at rest the only all-cell background is the user's own trade, and it is very soft
  const allCells = tapeCss.filter((l) => /> td \{/.test(l));
  assert.deepEqual(allCells, ["tr.tp-flash > td { position: relative; }", "tr.tp-mine > td { @apply bg-acc/[0.06]; }"]);
  assert.match(rowTag, /"border-t border-white\/\[0\.04\] transition-colors hover:bg-white\/\[0\.03\]"/, "a faint highlight under the pointer");
});

test("the side is a 2px bar on the row's leading edge, in the theme's up / down colour", () => {
  assert.ok(tapeCss.includes("tr.tp-buy > td:first-child, tr.tp-sell > td:first-child { position: relative; }"));
  assert.ok(tapeCss.includes('tr.tp-buy > td:first-child::before, tr.tp-sell > td:first-child::before { content: ""; position: absolute; inset-inline-start: 0; top: 6px; bottom: 6px; width: 2px; border-radius: 2px; pointer-events: none; }'));
  assert.ok(tapeCss.includes("tr.tp-buy > td:first-child::before { @apply bg-up; }"));
  assert.ok(tapeCss.includes("tr.tp-sell > td:first-child::before { @apply bg-down; }"));
  // a big trade: the same 2px bar, taller. Declared after the base rule (equal specificity: the later one wins).
  const big = tapeCss.indexOf("tr.tp-big > td:first-child::before { top: 3px; bottom: 3px; }");
  assert.ok(big > tapeCss.findIndex((l) => l.includes("top: 6px")), "the big-trade bar overrides the base bar");
  assert.match(rowTag, /t\.side === "buy" \? "tp-buy" : "tp-sell", isBigTrade\(t\.valueUsd\) && "tp-big"/);
});

test("the Type pill: fixed width, rounded, a 12-15% tint with coloured text; a live big buy in the same pill style", () => {
  const cell = row.slice(row.indexOf(`<td className="${tds[1]}"`), row.indexOf("<td", row.indexOf(`<td className="${tds[1]}"`) + 4));
  const pill = cell.match(/<span className=\{clsx\("([^"]*)", t\.side === "buy" \? "bg-up\/\[(0\.\d+)\] text-up" : "bg-down\/\[(0\.\d+)\] text-down"\)\} data-tape-side=\{t\.side\}>\{t\.side === "buy" \? "Buy" : "Sell"\}<\/span>/);
  assert.ok(pill, "the Buy / Sell pill");
  for (const c of ["flex", "h-5", "w-10", "items-center", "justify-center", "rounded-md", "font-sans", "text-[11px]", "font-semibold"]) assert.ok(has(pill[1], c), `pill: ${c}`);
  assert.equal(pill[2], pill[3], "buys and sells tinted alike");
  assert.ok(Number(pill[2]) >= 0.12 && Number(pill[2]) <= 0.15, `tint ${pill[2]} within 12-15%`);
  const big = cell.match(/<span className="([^"]*)" data-tape-side=\{t\.side\} data-big-buy>Big buy<\/span>/);
  assert.ok(big, "the Big buy chip keeps its hook");
  for (const c of ["flex", "h-5", "items-center", "justify-center", "rounded-md", "font-sans", "text-[11px]", "text-up"]) assert.ok(has(big[1], c), `big pill: ${c}`);
  assert.match(cell, /\{bigRows\.has\(rowKey\(t\)\) \? \(/, "one pill per row: the live big buy's replaces the plain one");
  assert.equal((cell.match(/<span /g) || []).length, 2);
});

test("table-fixed, seven columns in order: Time, Type, USD, amount, Price, Maker, Tx", () => {
  assert.match(table, /^<table className="w-full table-fixed whitespace-nowrap text-xs leading-5" data-tape-table>/);
  assert.equal(ths.length, 7);
  assert.equal(tds.length, 7);
  const labels = [...head.matchAll(/<th [^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1]);
  assert.equal(labels[0], "Time");
  assert.equal(labels[1], "Type");
  assert.equal(labels[2], "USD");
  assert.equal(labels[3], '{symbol || "Tokens"}');
  assert.equal(labels[4], "Price");
  assert.match(labels[5], />Maker<\/span>/);
  assert.equal(labels[6], '<span className="sr-only">Tx</span>');
  assert.match(head, /<tr className="text-left text-\[10px\] uppercase tracking-wide text-mut">/, "small caps as before");
  // the row's cells carry the same seven things in the same order
  const order = ["shortAge(timeAgo(t.time))", "data-tape-side", "fmtUsdCompact(t.valueUsd)", "fmtCompact(t.tokenAmount)", "fmtPrice(t.priceUsd)", "shortAddr(t.trader)", "ex.tx(t.txHash)"];
  const pos = order.map((s) => row.indexOf(s, row.indexOf("<td")));
  assert.ok(pos.every((p) => p > 0), `every column has its content: ${pos}`);
  assert.deepEqual([...pos].sort((a, b) => a - b), pos, "in column order");
  // alignment: Time / Type / Maker at the start, the three figures at the end, every figure tabular
  for (const i of [0, 1, 5]) assert.ok(has(ths[i], "text-start"), `th ${i} start`);
  for (const i of [2, 3, 4]) { assert.ok(has(ths[i], "text-end"), `th ${i} end`); assert.ok(has(tds[i], "text-end"), `td ${i} end`); }
  assert.ok(has(tds[6], "text-end"), "the tx icon at the row's end");
  assert.match(table, /<tbody className="num">/);
  // colours: USD by side; amount and price neutral; address muted; unknowns a hyphen
  assert.ok(has(tds[3], "text-fg") && /^text-fg(\/\d+)?$/.test(tds[4].split(/\s+/).find((c) => c.startsWith("text-fg"))), "amount and price in the neutral text colour");
  assert.ok(has(tds[0], "text-mut"));
  assert.match(row, /className="relative min-w-0 text-mut transition hover:text-acc /, "the address muted");
  assert.match(row, /\{t\.valueUsd > 0 \? fmtUsdCompact\(t\.valueUsd\) : "-"\}/);
  assert.match(row, /\{t\.tokenAmount > 0 \? fmtCompact\(t\.tokenAmount\) : "-"\}/);
  assert.match(row, /\{t\.priceUsd > 0 \? `\$\$\{fmtPrice\(t\.priceUsd\)\}` : "-"\}/, "the fill's own USD price through the page's tiny-price formatter");
  assert.match(row, /\{!t\.trader \? <span className="text-mut">-<\/span> : ex \? \(/, "an unknown maker is a hyphen");
});

test("phone: the token amount and Price are hidden under 640px, on the header and on the rows", () => {
  for (const [name, list] of [["th", ths], ["td", tds]]) {
    for (const i of [3, 4]) assert.ok(has(list[i], "hidden") && has(list[i], "sm:table-cell"), `${name} ${i} is hidden sm:table-cell`);
    for (const i of [0, 1, 2, 5, 6]) assert.ok(!has(list[i], "hidden"), `${name} ${i} stays on a phone`);
  }
});

// ── the layout arithmetic ────────────────────────────────────────────────────────────────────────────────────
// Fixed table layout: a percentage column takes that share of the table, a length column its length, and the one
// column without a width (Maker) takes what is left. Widths are read from the header cells' own classes.
const widthOf = (cls, sm, T) => {
  const list = cls.split(/\s+/);
  const pick = (prefix) => list.map((c) => (c.startsWith(prefix) ? c.slice(prefix.length) : "")).find((c) => /^w-(\[\d+%\]|\d+)$/.test(c));
  const w = (sm && pick("sm:")) || (list.find((c) => /^w-(\[\d+%\]|\d+)$/.test(c)) ?? null);
  if (!w) return null; // auto
  const pct = w.match(/^w-\[(\d+)%\]$/);
  return pct ? (T * Number(pct[1])) / 100 : Number(w.slice(2)) * 4;
};
// a Tailwind spacing class on a cell, in px (0 when the cell has none): pad(cls, "ps", sm)
const pad = (cls, side, sm) => {
  const list = cls.split(/\s+/);
  const get = (prefix) => { const c = list.find((x) => x.startsWith(`${prefix}${side}-`)); return c ? Number(c.slice(prefix.length + side.length + 1)) * 4 : null; };
  return (sm ? get("sm:") : null) ?? get("") ?? 0;
};
function columns(T, sm) {
  const idx = sm ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 5, 6];
  const w = idx.map((i) => widthOf(ths[i], sm, T));
  const autos = w.map((x, k) => (x === null ? idx[k] : -1)).filter((i) => i >= 0);
  assert.deepEqual(autos, [5], "Maker is the one column that takes the rest");
  const rest = T - w.reduce((a, x) => a + (x ?? 0), 0);
  const out = {};
  let x = 0;
  idx.forEach((i, k) => { const width = w[k] ?? rest; out[i] = { x, w: width }; x += width; });
  assert.ok(Math.abs(x - T) < 1e-6, "the columns add up to the table: it is exactly as wide as its card");
  return out;
}
// Text widths. Figures and addresses are JetBrains Mono at 12px (.num on the tbody): every glyph advances 0.6em.
const CH = 7.2;
const CHIP = 3 * 6 + 8; // "You" / "DEV": three 10px mono characters + px-1
const PILL = 40; // w-10
const ADDR = 11 * CH; // shortAddr: 6 + 1 + 4 characters
// the table's width: the viewport less the page gutter, the card's padding and its 1px border
const tableAt = (viewport) => viewport - 2 * (viewport < 640 ? 12 : 16) - 2 * 16 - 2;

test("the arithmetic's premises: the page gutter, the card and the box sizes it assumes", () => {
  assert.match(read("app/(site)/layout.tsx"), /className="mx-auto min-h-\[100svh\] max-w-7xl px-3 py-5 sm:px-4 sm:py-7"/, "page gutter 12px, 16px from 640px, content capped at 1280px");
  assert.match(page, /<div className="glass mt-4 p-4 lg:mt-6">\n\s+<div className="mb-3 flex flex-wrap items-center justify-between gap-2">\n\s+<div className="tabs" role="tablist" aria-label="Trades or holders">/, "the table's card pads 16px");
  assert.match(page, /<div className="grid grid-cols-\[minmax\(0,1fr\)\] gap-4 lg:grid-cols-3 lg:gap-6">/);
  assert.match(page, /<div className="min-w-0 lg:col-span-2">/, "from 1024px the table has two of three columns");
  assert.equal(tableAt(375), 317);
  assert.equal(tableAt(640), 574);
  // from 1280px: content 1280 - 32, two of three columns with 24px gaps, less the card's padding and border
  assert.equal(((1280 - 32 - 48) / 3) * 2 + 24 - 34, 790);
  assert.match(row, /className="-my-2\.5 inline-grid h-10 w-9 place-items-center text-mut transition hover:text-acc sm:w-10"/, "the tx link: 36px wide on a phone, 40px from 640px, 40px tall");
  assert.ok(has(ths[6], "w-9") && has(ths[6], "sm:w-11"), "its column: 36px, 44px from 640px");
});

test("a 375px phone (and 360px): five columns, everything fits, nothing overflows", () => {
  for (const viewport of [375, 360]) {
    const T = tableAt(viewport);
    const c = columns(T, false);
    const need = {
      0: pad(ths[0], "ps", false) + 3 * CH, // "59m" after the edge bar's 8px
      1: PILL,
      2: 6 * CH + 8, // "$99.99" / "$12.3K" + the 8px inside the size bar
      5: pad(tds[5], "ps", false) + ADDR + 4 + CHIP, // the address and a "You" chip
      6: 36, // the tx link, exactly its column
    };
    for (const i of [0, 1, 2, 5, 6]) assert.ok(c[i].w >= need[i], `${viewport}px: column ${i} is ${c[i].w.toFixed(1)}px, needs ${need[i].toFixed(1)}px`);
    assert.equal(c[6].w, 36);
    assert.ok(Math.abs(c[6].x + c[6].w - T) < 1e-6, "the last column ends at the card's edge: no horizontal scroll");
  }
  assert.equal(pad(ths[0], "ps", false), 8);
  assert.equal(pad(tds[0], "ps", false), 8);
  // the Maker cell can't push past its column: the address gives way (ellipsis) before a chip does
  assert.match(row, /<div className="flex items-center">\n\s+<span className="hidden flex-1 sm:block" \/>/);
  assert.match(row, /className="relative min-w-0 [^"]*"><span className="block truncate">\{shortAddr\(t\.trader\)\}<\/span><\/a>/);
  assert.match(row, /<span className="flex flex-1 items-center gap-1 ps-1">/);
  assert.equal((row.match(/"shrink-0 rounded /g) || []).length, 2, "the two chips (DEV / LINKED, You) never shrink");
});

// The six gaps between a typical row's inks at a table width, left to right: time | pill | USD | amount | price |
// address | tx icon. Typical inks: "59m", the pill, "$12.3K", "12.34K", "$0.0₅123", the 11-character address.
function gaps(T) {
  const c = columns(T, true);
  const timeEnd = pad(tds[0], "ps", true) + 3 * CH;
  const pill = [c[1].x, c[1].x + PILL];
  const usdEnd = c[2].x + c[2].w - 8; // the figure sits 8px inside the size bar (pe-2 on its span)
  const usd = [usdEnd - 6 * CH, usdEnd];
  const amtEnd = c[3].x + c[3].w - pad(tds[3], "pe", true);
  const amt = [amtEnd - 6 * CH, amtEnd];
  const priceEnd = c[4].x + c[4].w - pad(tds[4], "pe", true);
  const price = [priceEnd - 8 * CH, priceEnd];
  // Maker: the address between two equal spacers inside the cell's content box
  const box = [c[5].x + pad(tds[5], "ps", true), c[5].x + c[5].w];
  const addrAt = box[0] + (box[1] - box[0] - ADDR) / 2;
  const addr = [addrAt, addrAt + ADDR];
  const icon = [T - 20 - 6, T - 20 + 6]; // a 12px icon centred in the 40px link at the row's end
  return { c, list: [pill[0] - timeEnd, usd[0] - pill[1], amt[0] - usd[1], price[0] - amt[1], addr[0] - price[1], icon[0] - addr[1]], spacer: (box[1] - box[0] - ADDR) / 2 };
}

test("desktop: seven columns fit from 640px; at the owner's ~800px table the gaps are even (nothing crammed, nothing orphaned)", () => {
  // the narrowest seven-column table (a 640px viewport)
  const narrow = gaps(tableAt(640));
  const need = { 0: 12 + 4 * CH, 1: 52, 2: 7 * CH + 8, 3: 7 * CH + 12, 4: 10 * CH + 12, 5: 6 + ADDR + 4 + CHIP, 6: 40 };
  for (const i of Object.keys(need)) assert.ok(narrow.c[i].w >= need[i], `574px table: column ${i} is ${narrow.c[i].w.toFixed(1)}px, needs ${need[i].toFixed(1)}px`);
  assert.ok(Math.min(...narrow.list) >= 30, `574px table: no gap under 30px (${narrow.list.map((g) => g.toFixed(0))})`);
  assert.ok(Math.max(...narrow.list) / Math.min(...narrow.list) <= 1.5, `574px table: gaps within 1.5x of each other (${narrow.list.map((g) => g.toFixed(0))})`);
  // the owner's screen: a 1280px+ viewport gives a 790px table
  const wide = gaps(790);
  assert.ok(Math.min(...wide.list) >= 60 && Math.max(...wide.list) <= 90, `790px table: every gap 60-90px (${wide.list.map((g) => g.toFixed(0))})`);
  assert.ok(Math.max(...wide.list) / Math.min(...wide.list) <= 1.25, `790px table: gaps within 1.25x of each other (${wide.list.map((g) => g.toFixed(0))})`);
  // the address sits midway between the price and the tx icon at every width (the old layout crammed it against the amount)
  for (const T of [574, 619, 702, 790, 957]) {
    const g = gaps(T).list;
    assert.ok(Math.abs(g[4] - g[5]) <= 2, `${T}px: price-to-address ${g[4].toFixed(1)}px, address-to-icon ${g[5].toFixed(1)}px`);
    assert.ok(Math.max(...g) / Math.min(...g) <= 1.5, `${T}px: gaps within 1.5x (${g.map((x) => x.toFixed(0))})`);
  }
  // a DEV chip and a "You" chip both fit beside the address from a 1024px viewport (a 619px table) up
  assert.ok(2 * gaps(619).spacer >= 4 + CHIP + 4 + CHIP, "address + two chips fit the Maker column at 1024px");
  // the Maker header starts where the addresses start: an 11-character box between the same spacers
  assert.match(head, /<span className="flex"><span className="hidden flex-1 sm:block" \/><span className="flex w-\[11ch\] font-mono text-xs"><span className="font-sans text-\[10px\] leading-5">Maker<\/span><\/span><span className="flex-1" \/><\/span>/);
  assert.equal(pad(ths[5], "ps", true), pad(tds[5], "ps", true));
  assert.equal(pad(ths[5], "ps", false), pad(tds[5], "ps", false));
  assert.ok(has(ths[3], "truncate"), "a long symbol in the amount header is cut, it never widens a fixed column");
});

test("size bar: square-root scale against the largest trade listed, clamped to 4-100%, nothing for an unknown value", () => {
  assert.equal(R.SIZE_BAR_MIN, 4);
  assert.equal(R.SIZE_BAR_MAX, 100);
  assert.equal(R.sizeBarPct(500, 500), 100);
  assert.equal(R.sizeBarPct(125, 500), 50, "a quarter of the value is half the bar");
  assert.equal(R.sizeBarPct(5, 500), 10);
  assert.equal(R.sizeBarPct(0.01, 5000), 4, "a tiny trade keeps a 4% sliver");
  assert.equal(R.sizeBarPct(9000, 500), 100, "never wider than its cell");
  for (const u of [0, -3, NaN, Infinity, undefined, null]) assert.equal(R.sizeBarPct(u, 500), 0, `unknown USD ${u}: no bar`);
  for (const m of [0, -1, NaN, Infinity]) assert.equal(R.sizeBarPct(50, m), 0, `unknown largest ${m}: no bar`);
  for (let u = 0.001; u < 1e6; u *= 3.7) { const p = R.sizeBarPct(u, 4321); assert.ok(p >= 4 && p <= 100, `${u} -> ${p}`); }
  assert.ok(R.sizeBarPct(40, 1000) < R.sizeBarPct(90, 1000), "monotonic");
  assert.equal(R.maxKnownUsd([{ valueUsd: 3 }, { valueUsd: 0 }, { valueUsd: NaN }, { valueUsd: 77.5 }, { valueUsd: Infinity }]), 77.5);
  assert.equal(R.maxKnownUsd([{ valueUsd: 0 }]), 0);
  assert.equal(R.maxKnownUsd([]), 0);
  // wiring: the largest is read once, in a memo over the filtered list (outliers left out), never per row
  assert.match(page, /const tapeShown = useMemo\(\(\) => \{\n\s+const rows = tape\.filter\(\(t\) => tapeFilter === "all" \|\| \(tapeFilter === "mine" \? isMine\(t\) : t\.side === tapeFilter\)\);\n\s+return \{ rows, maxUsd: maxKnownUsd\(rows\.filter\(\(t\) => !rowOut\(t\)\)\) \};\n\s+\}, \[tape, tapeFilter, ownTx, myAddr, rowOut\]\);/);
  assert.equal(page.split("maxKnownUsd(").length - 1, 1, "one call on the whole page");
  assert.doesNotMatch(row, /maxKnownUsd|Math\.max/);
  // the bar: an absolutely positioned child of the USD cell, width only, 8-10% of the side's colour
  assert.ok(has(tds[2], "relative"));
  const bar = row.match(/<span aria-hidden data-tape-size className=\{clsx\("([^"]*)", t\.side === "buy" \? "bg-up\/\[(0\.\d+)\]" : "bg-down\/\[(0\.\d+)\]"\)\} style=\{\{ width: `\$\{sizeBarPct\(rowOut\(t\) \? 0 : t\.valueUsd, tapeShown\.maxUsd\)\}%` \}\} \/>/);
  assert.ok(bar, "the size bar");
  for (const c of ["pointer-events-none", "absolute", "inset-y-[5px]", "end-0", "rounded"]) assert.ok(has(bar[1], c), `bar: ${c}`);
  assert.equal(bar[2], bar[3]);
  assert.ok(Number(bar[2]) >= 0.08 && Number(bar[2]) <= 0.1, `bar tint ${bar[2]} within 8-10%`);
  assert.match(row, /<span className="relative pe-2">\{t\.valueUsd > 0 \? fmtUsdCompact\(t\.valueUsd\) : "-"\}<\/span>/, "the figure paints over its bar");
});

test("time: a short age without 'ago', the full date and time in the title; timeAgo unchanged for its other callers", () => {
  const now = Date.now() / 1000;
  assert.equal(F.timeAgo(now - 480), "8m ago", "lib/format's helper still says 'ago'");
  assert.equal(R.shortAge(F.timeAgo(now - 480)), "8m");
  assert.equal(R.shortAge(F.timeAgo(now - 3)), "now");
  assert.equal(R.shortAge(F.timeAgo(now - 45)), "45s");
  assert.equal(R.shortAge(F.timeAgo(now - 3700)), "1h");
  assert.equal(R.shortAge(F.timeAgo(now - 3 * 86400 - 5)), "3d");
  assert.equal(R.shortAge(F.timeAgo(now + 600)), "now", "a landed trade stamped ahead of this clock");
  assert.equal(R.shortAge(F.timeAgo(0)), "-", "an unknown time is a hyphen");
  assert.equal(R.shortAge(F.timeAgo(NaN)), "-");
  for (const age of [0, 9, 10, 59, 60, 3599, 3600, 86399, 86400, 400 * 86400]) {
    const s = R.shortAge(F.timeAgo(now - age));
    assert.match(s, /^(now|\d{1,2}s|\d{1,2}m|\d{1,2}h|\d+d)$/, `${age}s -> ${s}`);
    assert.doesNotMatch(s, /ago/);
  }
  assert.equal(R.tapeWhen(1_800_000_000), new Date(1_800_000_000 * 1000).toLocaleString());
  assert.ok(R.tapeWhen(1_800_000_000).length >= 8, "a full date and time, in the reader's own locale");
  assert.equal(R.tapeWhen(0), undefined);
  assert.equal(R.tapeWhen(NaN), undefined);
  assert.match(row, /<td className="[^"]*" title=\{tapeWhen\(t\.time\)\}>\{shortAge\(timeAgo\(t\.time\)\)\}<\/td>/);
  assert.match(page, /timeAgo\(d\.pair\.createdAt\) \|\| new Date\(d\.pair\.createdAt \* 1000\)\.toLocaleDateString\(\)/, "the pool's Created line keeps the long form");
  assert.match(read("lib/format.ts"), /if \(d < 3600\) return `\$\{Math\.floor\(d \/ 60\)\}m ago`;/);
});

test("own trades: a small 'You' chip beside the maker and a very soft wash, no outline box", () => {
  assert.match(rowTag, /isMine\(t\) && "tp-mine"/);
  assert.match(row, /\{isMine\(t\) && <span className="shrink-0 rounded bg-acc\/15 px-1 text-\[10px\] font-bold leading-4 text-acc" title="Your trade \(this wallet\)" data-tape-you>You<\/span>\}/);
  assert.ok(row.indexOf("data-tape-you") > row.indexOf("shortAddr(t.trader)"), "after the address");
  assert.ok(tapeCss.includes("tr.tp-mine > td { @apply bg-acc/[0.06]; }"));
  for (const l of tapeCss) assert.doesNotMatch(l, /outline|border:/, `no box around a row: ${l}`);
});

test("big trades and the landed flash keep their rules, restyled", () => {
  assert.match(rowTag, /data-big=\{isBigTrade\(t\.valueUsd\) \? t\.side : undefined\}/);
  assert.match(rowTag, /data-flash=\{flash\.get\(rowKey\(t\)\)\}/);
  assert.match(rowTag, /flash\.has\(rowKey\(t\)\) && `tp-flash tp-flash-\$\{flash\.get\(rowKey\(t\)\)\}`/);
  assert.ok(row.includes('isBigTrade(t.valueUsd) ? "font-bold" : "font-medium"'), "a big trade's USD is bolder");
  assert.match(page, /import \{ isBigTrade \} from "@\/lib\/bigTrades";/);
  // the flash: a glow laid over each cell that only fades (opacity), plus the row's slide (transform)
  assert.ok(css.includes("@keyframes tp-glow { from { opacity: 1; } to { opacity: 0; } }"));
  assert.ok(tapeCss.includes('tr.tp-flash > td::after { content: ""; position: absolute; inset: 0; pointer-events: none; opacity: 0; animation: tp-glow 1.2s ease-out; }'));
  assert.ok(tapeCss.includes("tr.tp-flash-buy > td::after { @apply bg-up/30; }"));
  assert.ok(tapeCss.includes("tr.tp-flash-sell > td::after { @apply bg-down/30; }"));
  assert.ok(tapeCss.includes("tr.tp-flash-big > td::after { @apply bg-up/50; animation-duration: 1.6s; }"));
  // reduced motion: the row no longer moves; the glow, a plain fade, stays
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n\s+tr\.tp-flash, tr\.tp-flash-big, \.tp-tick, \.tp-bump, \.tp-ring \{ animation: none; \}\n\}/);
  const block = css.slice(css.indexOf("@keyframes tp-glow"));
  for (const m of block.matchAll(/@keyframes [\w-]+ \{([^\n]*)\}/g)) assert.doesNotMatch(m[1], /\b(top|left|right|width|height|margin|padding|inset)[\w-]*\s*:/, `no keyframe moves the layout: ${m[0]}`);
});

test("theme tokens only: no STARKPad (or any) colour literal in the tape's rules or its markup", () => {
  const literal = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
  for (const l of tapeCss) assert.doesNotMatch(l, literal, `a colour literal in: ${l}`);
  assert.doesNotMatch(table, literal, "a colour literal in the table's markup");
  for (const starkpad of ["62, 224, 143", "236, 107, 107", "236, 121, 107", "3ee08f", "ec6b6b", "ec796b"]) {
    assert.ok(!tapeCss.join("\n").toLowerCase().includes(starkpad), `STARKPad's ${starkpad} in the tape rules`);
    assert.ok(!table.toLowerCase().includes(starkpad), `STARKPad's ${starkpad} in the table`);
  }
  // every colour in the tape's rules comes from a token, through @apply
  const applied = tapeCss.flatMap((l) => [...l.matchAll(/@apply ([^;]+);/g)].map((m) => m[1]));
  assert.deepEqual(applied, ["bg-up", "bg-down", "bg-up/30", "bg-down/30", "bg-up/50", "bg-acc/[0.06]"]);
  // and every colour class in the markup names a token: up / down / fg / mut / acc / warn, or a white hairline
  const colours = new Set([...table.matchAll(/\b(?:text|bg|border)-(up|down|fg|mut|acc|warn|white|black|ink|panel|line|navy|steel|halo|brand|cyan|pink|danger)\b/g)].map((m) => m[1]));
  for (const c of colours) assert.ok(["up", "down", "fg", "mut", "acc", "warn", "white"].includes(c), `colour token ${c}`);
  assert.ok(["up", "down", "fg", "mut", "acc"].every((c) => colours.has(c)));
});

test("every hook and behaviour is kept: attributes, links, tap targets, filter, Load more, empty states, landed-only", () => {
  for (const a of ["data-tape-row", "data-tx={t.txHash}", "data-big=", "data-flash=", "data-outlier={rowOut(t) || undefined}", "data-legs={t.legs}", 'rowOut(t) && "opacity-40"']) assert.ok(rowTag.includes(a), `row: ${a}`);
  assert.ok(rowTag.startsWith("<tr key={rowKey(t)} data-tape-row "));
  assert.match(rowTag, /title=\{rowOut\(t\) \? "Outlier: priced far from the trades around it, left off the chart" : `/);
  for (const a of ["data-tape-filter", "data-tape-more", "data-big-buy", "data-tape-table"]) assert.equal(page.split(a).length - 1, 1, `${a} once`);
  // the insider chips, after the address like the holders list
  assert.match(row, /\{devs\.has\(canonical\(t\.trader\)\) && \(insider\(t\.trader\) === "LINKED" \? <span className="inline-block h-1\.5 w-1\.5 shrink-0 rounded-full bg-white\/35" title="Linked to the launch[^"]*" aria-label="Linked wallet" \/> : <span className=\{clsx\("shrink-0 rounded px-1 text-\[10px\] font-bold leading-4", t\.side === "sell" \? "bg-down\/15 text-down" : "bg-warn\/15 text-warn"\)\} title="The dev \(creator or a wallet it funded at launch\)">DEV<\/span>\)\}/);
  // explorer links; both tap targets at least 40px tall (the address: its 20px line + 12px above and below)
  assert.match(row, /<a href=\{ex\.address\(t\.trader\)\} target="_blank" rel="noreferrer" title=\{t\.trader\} className="relative min-w-0 text-mut transition hover:text-acc after:absolute after:-inset-y-3 after:-inset-x-1 after:content-\[''\]">/);
  assert.match(row, /<a href=\{ex\.tx\(t\.txHash\)\} target="_blank" rel="noreferrer" aria-label="Open the transaction in the explorer" className="-my-2\.5 inline-grid h-10 /);
  // filter, Load more, the empty and loading states
  assert.match(page, /\(\[\["all", "All"\], \["buy", "Buys"\], \["sell", "Sells"\], \["mine", "Mine"\]\] as const\)\.map\(\(\[k, l\]\) => \(\n\s+<button key=\{k\} type="button" aria-pressed=\{tapeFilter === k\} onClick=\{\(\) => setTapeFilter\(k\)\}/);
  assert.match(page, /\{tapeMore && \(\n\s+<button type="button" onClick=\{\(\) => void loadMore\(\)\} disabled=\{olderBusy\} aria-busy=\{olderBusy\} [^>]* data-tape-more>\{olderBusy \? "Loading…" : "Load more"\}<\/button>/);
  assert.match(page, /\) : tape\.length === 0 \? \(\n\s+partial \|\| syncing \? <div className="space-y-1\.5 py-2" aria-busy="true" aria-label="Loading trades">/);
  assert.match(page, /\{snOpen \? "No trades yet" : "No recent swaps"\}/);
  assert.match(page, /\{tapeShown\.rows\.length === 0 && <p className="py-6 text-center text-xs text-mut" data-tape-none>/, "a filter with no rows says so, outside the table (no stray cell in a fixed layout)");
  assert.ok(page.indexOf("data-tape-none") > page.indexOf("</table>", at), "after the table");
  // a trade is listed only after it has landed: one row template, fed by the tape of indexed trades, nothing pending
  assert.equal(table.split("<tr ").length - 1, 2, "the header row and the one row template");
  assert.match(table, /\{tapeShown\.rows\.map\(\(t\) => \(\n\s+<tr key=\{rowKey\(t\)\}/);
  assert.match(page, /const tape = useMemo\(\(\) => tapeRows\(listTrades, tapeN\), \[listTrades, tapeN\]\);/);
  assert.doesNotMatch(table, /pending|optimistic|sending|submitted/i);
  // house rules: no emoji and no en / em dash in the table's copy; a label inside <Tr> must be a dictionary key
  assert.doesNotMatch(table, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(table.replace(/\{\/\*[\s\S]*?\*\/\}/g, ""), /[–—]/);
  const keys = JSON.parse(read("lib/i18n/dict/keys.json"));
  for (const m of table.matchAll(/<Tr>([^<{][^<]*)<\/Tr>/g)) assert.ok(keys.includes(m[1]), `<Tr>${m[1]}</Tr> is not a dictionary key`);
});
