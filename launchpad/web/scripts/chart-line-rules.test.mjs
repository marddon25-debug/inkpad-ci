// Drag SL / TP on the chart: the pure rules (lib/chartLineRules.ts) and the wiring pins.
// Run: node --experimental-strip-types --test scripts/chart-line-rules.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const R = await import("../lib/chartLineRules.ts");
const read = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), "utf8");

test("gestures: a touch-first chart leaves the wheel to the page; a vertical finger drag always scrolls the page", () => {
  const phone = R.chartGestures(true), desk = R.chartGestures(false);
  assert.equal(phone.handleScroll.mouseWheel, false);
  assert.equal(phone.handleScale.mouseWheel, false);
  assert.equal(phone.handleScroll.vertTouchDrag, false);
  assert.equal(desk.handleScroll.vertTouchDrag, false);
  assert.equal(desk.handleScroll.mouseWheel, true);
  assert.equal(desk.handleScale.mouseWheel, true);
  assert.equal(phone.handleScale.pinch, true);
  assert.equal(phone.handleScroll.horzTouchDrag, true);
});

test("guard: SL below, TP above the current price of a long; clear message; unknown current price allows", () => {
  assert.equal(R.guardLine("sl", 0.8, 1), null);
  assert.equal(R.guardLine("tp", 1.3, 1), null);
  assert.equal(R.guardLine("sl", 1.2, 1), "A stop-loss must be below the current price ($1) for a long position.");
  assert.equal(R.guardLine("tp", 0.9, 1), "A take-profit must be above the current price ($1) for a long position.");
  assert.match(R.guardLine("sl", 1, 1), /stop-loss must be below/, "equal to the price is not below it");
  assert.match(R.guardLine("tp", 1, 1), /take-profit must be above/);
  assert.equal(R.guardLine("sl", 5, 0), null, "no current price: nothing to compare");
  assert.equal(R.guardLine(undefined, 5, 1), null);
  for (const bad of [0, -1, NaN, Infinity]) assert.equal(R.guardLine("sl", bad, 1), "Enter a price above zero.");
  assert.match(R.guardLine("below", 2, 1), /must be below the current price/);
  assert.match(R.guardLine("above", 0.5, 1), /must be above the current price/);
  assert.equal(R.guardLine("tp", 1, 2, (v) => `${v} STRK`), "A take-profit must be above the current price (2 STRK) for a long position.");
});

test("readout: % from now and estimated P/L; unknown stays null and prints \"-\", never 0", () => {
  const a = R.lineReadout(1.3, 1, { tokens: 100 });
  assert.ok(Math.abs(a.pct - 30) < 1e-9); assert.ok(Math.abs(a.pnlUsd - 30) < 1e-9); assert.equal(a.basis, "now");
  const b = R.lineReadout(0.8, 1, { tokens: 100, costUsd: 90 });
  assert.ok(Math.abs(b.pct + 20) < 1e-9); assert.ok(Math.abs(b.pnlUsd + 10) < 1e-9); assert.equal(b.basis, "cost");
  assert.deepEqual(R.lineReadout(1, 0, { tokens: 5 }), { pct: null, pnlUsd: null, basis: null });
  assert.deepEqual(R.lineReadout(1.5, 1, null), { pct: 50, pnlUsd: null, basis: null });
  assert.deepEqual(R.lineReadout(1.5, 1, { tokens: 0 }), { pct: 50, pnlUsd: null, basis: null });
  assert.equal(R.fmtLinePct(null), "-"); assert.equal(R.fmtLinePnl(null), "-");
  assert.equal(R.fmtLinePct(12.44), "+12.4%"); assert.equal(R.fmtLinePct(-3.1), "-3.10%"); assert.equal(R.fmtLinePct(250.4), "+250%");
  assert.equal(R.fmtLinePnl(12.4), "+$12.40"); assert.equal(R.fmtLinePnl(-0.0312), "-$0.0312"); assert.equal(R.fmtLinePnl(0), "$0.00");
  assert.equal(R.readoutText("$1.30", a), "$1.30 · +30.0% · est. +$30.00 vs now");
  assert.equal(R.readoutText("$0.80", b), "$0.80 · -20.0% · est. -$10.00");
  assert.equal(R.readoutText("$1", R.lineReadout(1, 0)), "$1 · -");
  for (const s of [R.readoutText("$1", a), R.fmtLinePct(null)]) assert.doesNotMatch(s, /—|–/, "no dashes other than the hyphen");
});

test("picking and typing: nearest line within reach, typed prices, the exact-price box value, defaults, clamping", () => {
  const ls = [{ id: "a", y: 100 }, { id: "b", y: 110 }, { id: "c", y: null }];
  assert.equal(R.hitLine(ls, 104, 7).id, "a");
  assert.equal(R.hitLine(ls, 106, 7).id, "b");
  assert.equal(R.hitLine(ls, 130, 7), null);
  assert.equal(R.hitLine(ls, 100, 0), null, "reach is exclusive");
  assert.equal(R.parsePriceInput("$1,234.5"), 1234.5);
  assert.equal(R.parsePriceInput("0.00042"), 0.00042);
  assert.equal(R.parsePriceInput("12k"), 12000);
  assert.equal(R.parsePriceInput("1.5M"), 1.5e6);
  assert.equal(R.parsePriceInput(".5"), 0.5);
  for (const bad of ["", "abc", "-1", "0", "1e5", "1..2", "$"]) assert.equal(R.parsePriceInput(bad), null, bad);
  assert.equal(R.priceInputValue(1234.56), "1235");
  assert.equal(R.priceInputValue(0.000000123456), "0.00000012346");
  assert.equal(R.priceInputValue(1.5), "1.5");
  assert.equal(R.priceInputValue(0), "");
  assert.doesNotMatch(R.priceInputValue(1.2e-9), /e/i);
  assert.ok(Math.abs(R.defaultLinePrice("sl", 2) - 1.6) < 1e-12);
  assert.ok(Math.abs(R.defaultLinePrice("tp", 2) - 2.6) < 1e-12);
  assert.equal(R.defaultLinePrice("sl", 0), 0);
  assert.equal(R.guardLine("sl", R.defaultLinePrice("sl", 2), 2), null);
  assert.equal(R.guardLine("tp", R.defaultLinePrice("tp", 2), 2), null);
  assert.equal(R.clampY(-5, 300), 2); assert.equal(R.clampY(400, 300), 298); assert.equal(R.clampY(150, 300), 150);
  assert.ok(R.HANDLE_PX >= 44);
});

test("wiring: 44 px touch handles with pointer capture, nothing saved by the drag alone, tools behind the orders flag, one order store", () => {
  const tools = read("components/chart/OrderLineTools.tsx");
  assert.match(tools, /style=\{\{ height: HANDLE_PX, minWidth: HANDLE_PX, transform:/);
  assert.match(tools, /touch-none select-none/, "a drag on the handle never scrolls or zooms the page");
  assert.match(tools, /setPointerCapture\(e\.pointerId\)/);
  assert.match(tools, /if \(e\.type === "pointercancel"\) return back\(\);/, "a gesture the browser took back saves nothing");
  for (const hook of ["data-line-add", "data-line-handle", "data-line-readout", "data-line-chip", "data-line-save", "data-line-cancel-move", "data-line-remove", "data-line-guard"]) assert.ok(tools.includes(hook), hook);
  assert.match(tools, /disabled=\{busy \|\| !!err\} onClick=\{\(\) => void save\(\)\} data-line-save/, "Save is off while the guard refuses the price");
  assert.doesNotMatch(tools, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(tools, /localStorage|sessionStorage|fetch\(/, "no second order store, no own API");

  const chart = read("components/PriceChart.tsx");
  assert.match(chart, /if \(e\.button !== 0 \|\| e\.pointerType !== "mouse"\) return;/, "a finger on the plot scrolls the page; it never grabs a line");
  assert.match(chart, /\.\.\.chartGestures\(\(coarseRef\.current = window\.matchMedia\?\.\("\(pointer: coarse\)"\)\.matches \?\? false\)\),/);
  assert.match(chart, /if \(p > 0 && lineToolsRef\.current\?\.offer\(d\.id, p, d\.from\)\) return;/, "a dropped saved line asks first");
  assert.match(chart, /if \(d\.cancel && lineToolsRef\.current\?\.offerRemove\(d\.id\)\) return;/);

  const card = read("components/starknet/orders/SnOrdersCard.tsx");
  assert.match(card, /useChartLinesPublisher\(token, "sn-orders-tools", NO_LINES, undefined, undefined, LIVE_ORDERS_ENABLED \? CHART_TOOLS : NO_TOOLS, onLineAdd\);/, "+ SL / + TP only where the order form itself is available");
  assert.match(card, /await placeSnGroup\(conn, address, \[\{ token, symbol, side: "sell", kind: k === "sl" \? "stop" : "limit", role: k,/, "the existing conditions API");
  assert.match(card, /title: `\$\{k\.toUpperCase\(\)\} \(not saved\)`/, "an unsaved line says so");
  for (const page of ["app/(site)/terminal/[address]/page.tsx", "app/(site)/starknet/curve/[token]/page.tsx"]) assert.match(read(page), /lineTools=\{orderLines\.tools\} onLineAdd=\{orderLines\.add\}/, page);
});
