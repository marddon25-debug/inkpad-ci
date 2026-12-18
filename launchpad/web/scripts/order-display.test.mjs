// The shared, framework-free order presentation (lib/live/orders.ts): labels, trigger summaries,
// chart lines and fill direction. Ported alongside the terminal's equivalents so the launchpad
// ticket, orders list and chart all read the same. Pure logic — no DOM, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { orderKindLabel, orderTrigger, orderChartLines, orderDirection, DCA_INTERVAL_LABEL } = await import("../lib/live/orders.ts");

test("orderKindLabel names each kind by side", () => {
  assert.equal(orderKindLabel({ side: "buy", kind: "limit" }), "Buy limit");
  assert.equal(orderKindLabel({ side: "sell", kind: "limit" }), "Sell limit");
  assert.equal(orderKindLabel({ side: "sell", kind: "stop" }), "Stop-loss");
  assert.equal(orderKindLabel({ side: "buy", kind: "stop" }), "Breakout buy");
  assert.equal(orderKindLabel({ side: "sell", kind: "bracket" }), "TP / SL");
  assert.equal(orderKindLabel({ side: "sell", kind: "trailing" }), "Trailing stop");
  assert.equal(orderKindLabel({ side: "buy", kind: "dca" }), "Buy DCA");
  assert.equal(orderKindLabel({ side: "buy" }), "Buy limit"); // undefined kind = limit
});

test("orderDirection derives from side when no explicit trigger", () => {
  assert.equal(orderDirection({ side: "buy" }), "below");
  assert.equal(orderDirection({ side: "sell" }), "above");
  assert.equal(orderDirection({ side: "buy", trigger: "above" }), "above");
});

test("orderTrigger summarises each kind", () => {
  assert.equal(orderTrigger({ side: "buy", kind: "limit", limitPrice: 1.5 }), "at or below $1.5");
  assert.equal(orderTrigger({ side: "sell", kind: "limit", limitPrice: 2 }), "at or above $2");
  assert.equal(orderTrigger({ side: "sell", kind: "stop", limitPrice: 0.8 }), "when ≤ $0.8");
  assert.equal(orderTrigger({ side: "buy", kind: "stop", limitPrice: 3 }), "when ≥ $3");
  assert.equal(orderTrigger({ side: "sell", kind: "bracket", tpPrice: 5, slPrice: 1 }), "TP $5 · SL $1");
  assert.equal(orderTrigger({ side: "sell", kind: "trailing", trail: 10, peak: 4 }), "10% below peak · peak $4");
  assert.equal(orderTrigger({ side: "buy", kind: "dca", dca: { everyMs: 86400000, rounds: 5, done: 2 } }), "2/5 rounds · every " + DCA_INTERVAL_LABEL[86400000]);
});

test("orderChartLines draws the right lines per kind and only while open", () => {
  // Limit: one line on the side's tone.
  const limit = orderChartLines({ side: "buy", kind: "limit", limitPrice: 1.5, status: "open" });
  assert.deepEqual(limit, [{ price: 1.5, tone: "buy", title: "Buy limit" }]);
  // Bracket: both TP and SL.
  const br = orderChartLines({ side: "sell", kind: "bracket", tpPrice: 5, slPrice: 1, status: "open" });
  assert.equal(br.length, 2);
  assert.deepEqual(br.map((l) => l.tone).sort(), ["sl", "tp"]);
  // Trailing: the computed stop below the peak.
  const tr = orderChartLines({ side: "sell", kind: "trailing", trail: 20, peak: 10, status: "open" });
  assert.deepEqual(tr, [{ price: 8, tone: "trail", title: "Trailing stop" }]);
  // DCA: no lines.
  assert.deepEqual(orderChartLines({ side: "buy", kind: "dca", dca: { everyMs: 3600000, rounds: 3, done: 0 }, status: "open" }), []);
  // Closed order: no lines whatever the kind.
  assert.deepEqual(orderChartLines({ side: "buy", kind: "limit", limitPrice: 1.5, status: "filled" }), []);
  // Title prefix is applied (used for the live/demo distinction).
  assert.equal(orderChartLines({ side: "sell", kind: "stop", limitPrice: 2, status: "open" }, "Live ")[0].title, "Live Stop-loss");
});
