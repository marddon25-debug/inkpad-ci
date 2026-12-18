// The Starknet bundle desk's UX pass (owner 2026-12-12: "a better ux for everything on that page to have it a perfect fit
// and even needs to be flexible to edit and fix things"): the layout store (order, collapse, heights, columns, STRK view,
// wallet names) read back safely, the two-column grid, resizable sections, column choosers, inputs that keep a decimal
// comma, the TradingView iframe + its CSP host, and the release marker.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { clampH, defaultLayout, moveSection, parseLabels, parseLayout, setHeight, setLabel, toggleClosed, toggleColumn, LEFT_SECTIONS, RIGHT_SECTIONS, MIN_H, MAX_H } from "../lib/starknet/deskLayout.ts";
import { typedAmount } from "../lib/starknet/deskInput.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("default layout: every section open on desktop, the market cards collapsed on a phone", () => {
  const d = defaultLayout(false);
  assert.deepEqual(d.order, { top: [], left: [...LEFT_SECTIONS], right: [...RIGHT_SECTIONS], bottom: [] });
  assert.deepEqual(d.closed, []);
  assert.deepEqual(defaultLayout(true).closed, ["chart", "strk", "alerts", "holders", "trades"]);
  assert.equal(d.strk, "tv");
});

test("a stored layout reads back cleaned: unknown ids dropped, missing ones put back, heights clamped", () => {
  const l = parseLayout(JSON.stringify({ v: 1, order: { left: ["wallets", "bogus", "fund"], right: ["trades"] }, closed: ["holders", "nope"], heights: { holders: 99999, chart: 10, fund: 300 }, hide: { holders: ["sold", "x"], trades: ["tx"] }, strk: "simple" }));
  assert.deepEqual(l.order.left, ["wallets", "trade", "fund", "claims", "tools"]); // a missing one goes back at its default place
  assert.deepEqual([...l.order.left].sort(), [...LEFT_SECTIONS].sort());
  assert.deepEqual([...l.order.right].sort(), [...RIGHT_SECTIONS].sort());
  assert.deepEqual(l.closed, ["holders"]);
  assert.deepEqual(l.heights, { holders: MAX_H, chart: MIN_H }); // fund is not resizable
  assert.deepEqual(l.hide, { holders: ["sold"], trades: ["tx"] });
  assert.equal(l.strk, "simple");
  for (const bad of [null, "", "{", "[]", JSON.stringify({ v: 3 })]) assert.deepEqual(parseLayout(bad), defaultLayout(false));
});

test("move, collapse, resize, columns", () => {
  let l = defaultLayout(false);
  l = moveSection(l, "trade", -1);
  assert.deepEqual(l.order.left.slice(0, 2), ["trade", "fund"]);
  assert.equal(moveSection(l, "trade", -1), l, "top stays top");
  l = moveSection(l, "holders", 1);
  assert.equal(l.order.right.at(-1), "holders", "bottom stays bottom");
  l = moveSection(l, "trades", 1);
  assert.deepEqual(l.order.right.slice(0, 3), ["chart", "strk", "trades"]);
  l = toggleClosed(l, "holders");
  assert.deepEqual(l.closed, ["holders"]);
  l = toggleClosed(l, "holders", true);
  assert.deepEqual(l.closed, []);
  l = setHeight(l, "chart", 700.4);
  assert.equal(l.heights.chart, 700);
  l = setHeight(l, "chart", null);
  assert.equal(l.heights.chart, undefined);
  l = toggleColumn(l, "holders", "entry");
  assert.deepEqual(l.hide.holders, ["entry"]);
  l = toggleColumn(l, "holders", "entry");
  assert.deepEqual(l.hide.holders, []);
  assert.equal(clampH(5), MIN_H);
});

test("wallet names + notes: one line, bounded, removed when both are empty; never a key-shaped id", () => {
  let x = setLabel({}, "0xabc", "  Sniper\n 1 ", "note");
  assert.deepEqual(x["0xabc"], { name: "Sniper 1", note: "note" });
  x = setLabel(x, "0xabc", "", "");
  assert.deepEqual(x, {});
  assert.deepEqual(parseLabels(JSON.stringify({ "0xabc": { name: "A".repeat(99) }, nothex: { name: "x" } })), { "0xabc": { name: "A".repeat(32), note: "" } });
  assert.deepEqual(parseLabels("{"), {});
});

test("typed amounts keep a decimal comma; a paste reads thousands separators", () => {
  assert.equal(typedAmount("0,", "0"), "0.");
  assert.equal(typedAmount("0,5", "0,"), "0.5");
  assert.equal(typedAmount("1.2.3", "1.2."), "1.23");
  assert.equal(typedAmount("1,000", ""), "1000");
  assert.equal(typedAmount("10 STRK", ""), "10");
});

test("page and desk: wide two-column grid, sections, column choosers, resizable heights, reset", () => {
  const page = read("app/(site)/starknet/bundle/page.tsx");
  const desk = read("components/bundle/StarknetDesk.tsx");
  const chart = read("components/bundle/DeskChart.tsx");
  const sec = read("components/bundle/DeskSection.tsx");
  assert.match(page, /width: "min\(calc\(100vw - 32px\), 2400px\)"/);
  assert.match(page, />Reset layout</);
  assert.match(read("components/bundle/DeskGrid.tsx"), /min-\[1400px\]:grid-cols-\[minmax\(600px,38%\)_minmax\(0,1fr\)\]/);
  for (const id of ["fund", "trade", "wallets", "claims", "tools"]) assert.match(desk, new RegExp(`<DeskSection key=\\{id\\} id="${id}"`));
  for (const id of ["chart", "strk", "alerts", "holders", "trades"]) assert.match(chart, new RegExp(`<DeskSection key=\\{id\\} id="${id}"`));
  assert.match(chart, /<ColumnChooser label="Holder book columns"/);
  assert.match(chart, /<ColumnChooser label="Trade history columns"/);
  assert.match(sec, /role="separator" aria-orientation="horizontal"/);
  assert.match(sec, /aria-label=\{`Move \$\{title\} up`\}/);
  assert.match(read("components/bundle/DeskHolders.tsx"), /maxHeight: "var\(--desk-h, 640px\)"/);
  assert.match(read("components/bundle/DeskTrades.tsx"), /maxHeight: "var\(--desk-h, 560px\)"/);
  // the amount fields keep a decimal comma and select on focus
  assert.doesNotMatch(desk, /replace\(\/\[\^0-9\.\]\/g, ""\)/);
  assert.match(desk, /onChange=\{\(e\) => setAmount\(typedAmount\(e\.target\.value, amount\)\)\} onFocus=\{selectOnFocus\}/);
});

test("STRK chart: TradingView iframe only, CSP frame host added, no TradingView script source", async () => {
  const sc = read("components/bundle/DeskStrkChart.tsx");
  assert.match(sc, /"https:\/\/s\.tradingview\.com\/widgetembed\/\?"/);
  assert.match(sc, /symbol: "BINANCE:STRKUSDT", interval, theme: "dark"/);
  assert.match(sc, /export const TV_STRK_SRC = tvStrkSrc\("60"\);/);
  assert.match(sc, /saveimage: "0"/);
  assert.match(sc, /const TV_TIMEOUT_MS = 8_000;/);
  assert.match(sc, />TradingView<\/button>/);
  assert.match(sc, />Simple<\/button>/);
  const cfg = createRequire(import.meta.url)("../next.config.js");
  const hs = await cfg.headers();
  const v = hs.find((x) => x.source === "/starknet/:path*").headers[0].value;
  assert.match(v, /frame-src [^;]*https:\/\/s\.tradingview\.com/);
  assert.doesNotMatch(v.split("; ").find((x) => x.startsWith("script-src")), /tradingview/);
});

test("release marker (UX pass 2026-12-12) is a visible string", () => {
  assert.match(read("components/bundle/DeskHolders.tsx"), /"Show exited investors"/);
  assert.match(read("app/(site)/starknet/bundle/page.tsx"), /Arrange the desk: collapse, move or resize any section\./);
  assert.match(read("components/bundle/DeskOrganicPnl.tsx"), />Other holders P&amp;L</);
  assert.match(read("components/bundle/DeskHolders.tsx"), /<DeskOrganicPnl rows=\{base\} /);
  assert.doesNotMatch(read("components/bundle/DeskOrganicPnl.tsx"), /sold now|sellAll/i, "no unbacked 'if all sold now' figure");
});

test("Trades sit under the chart: the default, and once for layouts saved before (owner 2026-12-12)", async () => {
  const L = await import("../lib/starknet/deskLayout.ts");
  assert.deepEqual([...L.RIGHT_SECTIONS].slice(0, 2), ["chart", "trades"]);
  const old = JSON.stringify({ v: 1, order: { left: [...L.LEFT_SECTIONS], right: ["chart", "strk", "alerts", "holders", "trades"] } });
  const once = L.parseLayout(old);
  assert.deepEqual(once.order.right, ["chart", "trades", "strk", "alerts", "holders"]);
  // after that, the user's own moves stick
  const moved = { ...once, order: { ...once.order, right: ["strk", "chart", "alerts", "holders", "trades"] } };
  assert.deepEqual(L.parseLayout(JSON.stringify(moved)).order.right, ["strk", "chart", "alerts", "holders", "trades"]);
});

// ── movable sections (owner 2026-12-12: "make sections dynamic, like i can move them to places and so on ..") ──
const L = await import("../lib/starknet/deskLayout.ts");
const flat = (l) => L.PLACES.flatMap((p) => l.order[p]);
const once = (l, why) => assert.deepEqual([...flat(l)].sort(), [...L.ALL_SECTIONS].sort(), why);

test("cross-column moves: any section to either column, a band, a given spot; drops on itself are no move", () => {
  let l = defaultLayout(false);
  l = L.moveTo(l, "chart", "left", 0);
  assert.deepEqual(l.order.left, ["chart", "fund", "trade", "wallets", "claims", "tools"]);
  assert.deepEqual(l.order.right, ["trades", "strk", "alerts", "holders"]);
  l = L.moveTo(l, "fund", "right", 99);
  assert.equal(l.order.right.at(-1), "fund");
  l = L.moveTo(l, "wallets", "right", 1);
  assert.deepEqual(l.order.right.slice(0, 2), ["trades", "wallets"]);
  // same place: index counts in the list before the move (a drop below the next one moves one down)
  l = L.moveTo(l, "trades", "right", 2);
  assert.deepEqual(l.order.right.slice(0, 2), ["wallets", "trades"]);
  assert.equal(L.moveTo(l, "trades", "right", 1), l, "drop just above itself");
  assert.equal(L.moveTo(l, "trades", "right", 2), l, "drop just below itself");
  // full-width bands, then back into a column
  l = L.moveCmd(l, "holders", "top");
  assert.deepEqual(l.order.top, ["holders"]);
  l = L.moveCmd(l, "alerts", "bottom");
  assert.deepEqual(l.order.bottom, ["alerts"]);
  l = L.moveCmd(l, "holders", "left");
  assert.deepEqual(l.order.top, []);
  assert.equal(l.order.left.at(-1), "holders");
  // Move menu: to top / bottom of where it is, up / down, unchanged at an end
  l = L.moveCmd(l, "holders", "first");
  assert.equal(l.order.left[0], "holders");
  assert.equal(L.moveCmd(l, "holders", "up"), l);
  assert.equal(L.moveCmd(l, "holders", "first"), l);
  l = L.moveCmd(l, "holders", "down");
  assert.equal(l.order.left[1], "holders");
  l = L.moveCmd(l, "holders", "last");
  assert.equal(l.order.left.at(-1), "holders");
  assert.equal(L.moveCmd(l, "holders", "down"), l);
  assert.deepEqual(L.locate(l, "alerts"), { place: "bottom", index: 0, size: 1 });
  const can = L.moveOptions(l, "alerts");
  assert.deepEqual(can, { up: false, down: false, first: false, last: false, top: true, left: true, right: true, bottom: false });
  once(l);
  // a moved layout saves and reads back as is
  assert.deepEqual(parseLayout(JSON.stringify(l)).order, l.order);
});

test("old v1 saves read back with order, collapse, heights and columns kept (and the ov:2 trades move once)", () => {
  const v1 = { v: 1, ov: 2, order: { left: ["tools", "wallets", "fund", "trade", "claims"], right: ["holders", "chart", "trades", "strk", "alerts"] }, closed: ["strk", "tools"], heights: { holders: 900, wallets: 300 }, hide: { holders: ["sold"], trades: ["tx"] }, strk: "simple", mix: "both" };
  const l = parseLayout(JSON.stringify(v1));
  assert.equal(l.v, 2);
  assert.deepEqual(l.order, { top: [], left: v1.order.left, right: v1.order.right, bottom: [] });
  assert.deepEqual(l.closed, ["strk", "tools"]);
  assert.deepEqual(l.heights, { holders: 900, wallets: 300 });
  assert.deepEqual(l.hide, v1.hide);
  assert.equal(l.strk, "simple");
  assert.equal(l.mix, "both");
  // a v1 save from before order revision 2: trades go under the chart once, everything else as saved
  const pre = parseLayout(JSON.stringify({ v: 1, order: { left: ["trade", "fund", "wallets", "claims", "tools"], right: ["holders", "chart", "strk", "alerts", "trades"] } }));
  assert.deepEqual(pre.order.left, ["trade", "fund", "wallets", "claims", "tools"]);
  assert.deepEqual(pre.order.right, ["holders", "chart", "trades", "strk", "alerts"]);
});

test("parse cleans any places: unknown dropped, duplicates kept once, missing put back in their default column", () => {
  const l = parseLayout(JSON.stringify({ v: 2, ov: 2, order: { top: ["chart", "x"], left: ["chart", "holders", "fund"], right: ["fund", "trades", 7], bottom: "nope", side: ["strk"] } }));
  assert.deepEqual(l.order.top, ["chart"]);
  assert.deepEqual(l.order.left, ["holders", "trade", "wallets", "claims", "tools", "fund"]); // missing ones go back at their default index; chart stays in the top band (seen first)
  assert.deepEqual(l.order.bottom, []);
  once(l);
  for (const id of ["trade", "wallets", "claims", "tools"]) assert.ok(l.order.left.includes(id), id);
  for (const id of ["strk", "alerts"]) assert.ok(l.order.right.includes(id), id);
});

test("every section exactly once after any sequence of moves (property loop)", () => {
  let seed = 20261212;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const cmds = ["up", "down", "first", "last", ...L.PLACES];
  let l = defaultLayout(false);
  for (let i = 0; i < 5000; i++) {
    const id = L.ALL_SECTIONS[rnd(L.ALL_SECTIONS.length)];
    const k = rnd(4);
    if (k === 0) l = L.moveCmd(l, id, cmds[rnd(cmds.length)]);
    else if (k === 1) l = moveSection(l, id, rnd(2) ? 1 : -1);
    else if (k === 2) l = L.moveTo(l, id, L.PLACES[rnd(4)], rnd(14) - 2);
    else l = parseLayout(JSON.stringify(l));
    if (i % 97 === 0) once(l, `step ${i}`);
  }
  once(l);
  assert.equal(L.moveTo(l, "nope", "left", 0), l);
  assert.equal(L.moveTo(l, "chart", "middle", 0), l);
});

test("reset: the default layout comes back (client store removes the save)", () => {
  let l = L.moveCmd(L.moveCmd(defaultLayout(false), "chart", "top"), "fund", "right");
  assert.notDeepEqual(l.order, defaultLayout(false).order);
  const client = read("lib/client/deskLayout.ts");
  assert.match(client, /export function resetLayout\(\) \{\n  layout = defaultLayout\(narrow\(\)\);\n  write\(LAYOUT_KEY, null\);/);
  assert.deepEqual(parseLayout(null).order, defaultLayout(false).order);
});

test("drag and drop + Move menu are wired; one column reads left then right; release marker", () => {
  const grid = read("components/bundle/DeskGrid.tsx");
  const sec = read("components/bundle/DeskSection.tsx");
  const desk = read("components/bundle/StarknetDesk.tsx");
  const chart = read("components/bundle/DeskChart.tsx");
  // native HTML5 drag (mouse) + pointer events (touch, pen) from the grip, no drag library
  assert.match(sec, /draggable=\{!!drag\} data-desk-move/);
  assert.match(sec, /onDragStart=\{\(e\) => \{ if \(!drag\) return; close\(\); drag\.nativeStart\(id, e\); \}\}/);
  assert.match(sec, /onPointerDown=\{\(e\) => drag\?\.pointerStart\(id, e\)\}/);
  assert.match(grid, /onDragOver=\{onDragOver\} onDrop=\{onDrop\}/);
  assert.match(grid, /document\.elementFromPoint\(x, y\)/);
  assert.match(grid, /data-desk-drop-bar/);
  assert.match(grid, /Drop here: \$\{PLACE_NAMES\[place\]\}/);
  assert.doesNotMatch(read("package.json"), /dnd-kit|react-beautiful-dnd|sortablejs/);
  // Move menu entries + the live announcement
  for (const label of ["Up", "Down", "To top", "To bottom", "To left column", "To right column", "Full width, top", "Full width, bottom"]) assert.match(sec, new RegExp(`label: "${label}"`));
  assert.match(grid, /aria-live="polite" role="status" data-desk-move-status/);
  assert.match(grid, /moved to the \$\{PLACE_NAMES\[place\]\}, position/);
  // places in DOM order: top band, left, right, bottom band (one column = left then right)
  const order = ['{list("top")}', '{list("left")}', '{list("right")}', '{list("bottom")}'].map((m) => grid.indexOf(m));
  assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), "top, left, right, bottom");
  assert.match(grid, /min-\[1400px\]:grid-cols-\[minmax\(600px,38%\)_minmax\(0,1fr\)\]/);
  // one grid draws every section, wallet or market, wherever it sits
  assert.match(desk, /<DeskGrid wide render=\{\(id\) => walletSection\(id\) \?\? market\(id\)\}/);
  assert.match(chart, /return <>\{children\(section\)\}<\/>;/);
  assert.match(read("app/(site)/starknet/bundle/page.tsx"), /Drag a section by its grip, or use its Move menu, to put it in any column or full width\./);
});
