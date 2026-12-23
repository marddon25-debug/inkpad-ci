// The sizes INK's chart and its trade list are drawn in (lib/inkpad/chartShapes.ts), and that the chart keeps the credit its
// library's licence asks for. The drawing itself is looked at in a real browser (ci/inkpad-e2e.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/inkpad/chartShapes.ts");
const src = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("a bar leaves room between itself and the next, at every zoom", () => {
  for (let spacing = 2; spacing < 60; spacing += 0.25) {
    const w = C.inkBarWidth(spacing);
    assert.ok(w >= 1 && w <= 13 && (spacing < 2.2 || w < spacing), `${spacing}: ${w}`);
  }
  assert.equal(C.inkBarWidth(60), 13, "a few bars never become blocks");
  assert.equal(C.inkBarWidth(0), 1);
  assert.equal(C.inkBarWidth(NaN), 1);
});

test("a trade's drop grows with the trade and never covers its neighbour", () => {
  assert.ok(C.inkDropSize(2.6, 40) > C.inkDropSize(0.6, 40));
  assert.ok(C.inkDropSize(99, 40) <= 7);
  for (const spacing of [4, 6, 8, 12, 20]) assert.ok(C.inkDropSize(2.6, spacing) * 2 <= spacing, `drops ${spacing} apart touch`);
  assert.ok(C.inkDropSize(NaN, 10) > 0);
});

test("a tag on an axis never leaves it", () => {
  assert.equal(C.inkPlace(100, 40, 300), 80);
  assert.equal(C.inkPlace(5, 40, 300), 2);
  assert.equal(C.inkPlace(299, 40, 300), 258);
});

test("a trade's pour: the largest fills its row, small ones still show, nothing breaks on nothing", () => {
  assert.equal(C.inkRowFill(5, 5), 100);
  assert.equal(C.inkRowFill(1, 100), 10);
  assert.equal(C.inkRowFill(0, 100), 0);
  assert.equal(C.inkRowFill(1, 0), 0);
  assert.equal(C.inkRowFill(NaN, 1), 0);
  assert.equal(C.inkRowFill(7, 5), 100);
});

test("short amounts carry no idle zeros", () => {
  for (const [a, b] of [["790.00K", "790K"], ["12.50M", "12.5M"], ["4.28M", "4.28M"], ["100", "100"], ["1,200", "1,200"], ["0.050", "0.05"], ["3.00", "3"], ["1.00B", "1B"], ["-", "-"]]) assert.equal(C.inkShort(a), b);
});

test("the moment under the pointer is written in the reader's own clock", () => {
  assert.equal(C.inkClock(1797974400, false, "en-GB", "UTC"), "22 Dec, 21:20");
  assert.equal(C.inkClock(1797974400, true, "en-GB", "UTC"), "22 Dec, 21:20:00");
});

test("the chart library is named and linked, as its licence asks", () => {
  const s = src("components/PriceChart.tsx");
  assert.match(s, /attributionLogo: false/);
  assert.match(s, /href="https:\/\/www\.tradingview\.com\/"[^>]*className="ink-chart-by"/);
  assert.match(s, /TradingView, Inc\./);
});

test("a thousand figures make a handful of formatters: a page full of trades is drawn without making one for each", async () => {
  const N = Intl.NumberFormat, D = Intl.DateTimeFormat, plain = Number.prototype.toLocaleString, day = Date.prototype.toLocaleString; let n = 0;
  const count = (F) => new Proxy(F, { construct: (f, a) => { n++; return new f(...a); }, apply: (f, _, a) => { n++; return new f(...a); } });
  Intl.NumberFormat = count(N); Intl.DateTimeFormat = count(D); Number.prototype.toLocaleString = function (...a) { n++; return plain.apply(this, a); }; Date.prototype.toLocaleString = function (...a) { n++; return day.apply(this, a); };
  try {
    const F = await import("../lib/format.ts"), A = await import("../lib/chartFormat.ts");
    for (let i = 1; i <= 1_000; i++) { F.fmtAmount(i * 1.37); F.fmtUsd(i / 7); F.fmtPct(i / 3); F.fmtBase(i / 11); F.fmtPrice(i / 90_000); F.fmtDate(1_734_900_000 + i * 60, { time: true }); A.compactSig(i * 13.7, 4); A.axisLabel(i / 1e7, { usd: true, digits: 4, mcap: false, sym: "" }); }
    assert.ok(n <= 16, `${n} made`);
    assert.equal(F.fmtUsd(1234.5), "$1,234.50"); assert.equal(F.fmtAmount(1999.991317), "1,999.99"); assert.equal(A.compactSig(4481, 4), "4.481K"); assert.match(F.fmtDate(1_734_940_000, { time: true }), /^Dec 2\d, 2024, \d\d:\d\d$/);
  } finally { Intl.NumberFormat = N; Intl.DateTimeFormat = D; Number.prototype.toLocaleString = plain; Date.prototype.toLocaleString = day; }
});

test("the chart asks for its own height only when there is an order line to place: each question lays the whole page out", () => {
  const src = readFileSync(new URL("../components/chart/OrderLineTools.tsx", import.meta.url), "utf8"), loop = src.slice(src.indexOf("const read = () => {"), src.indexOf("setInterval(read, 150)"));
  assert.match(loop, /if \(s && lines\.length\) \{\s+const h = plotH\(\);/); assert.equal(loop.split("plotH()").length, 2);
});
