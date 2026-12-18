// Continuous candles (lib/chartTrades.ts fillFlat): flat candles for empty buckets at the previous close, the live edge
// carried to now, bounded so a quiet token's chart is not flattened.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { fillFlat } = await import("../lib/chartTrades.ts");

const C = (time, o, c, v = 1) => ({ time, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: v });

test("gaps become flat candles at the previous close, volume 0, aligned to the bucket", () => {
  const out = fillFlat([C(600, 1, 2), C(780, 2, 3)], 60);
  assert.deepEqual(out.map((b) => b.time), [600, 660, 720, 780]);
  assert.deepEqual(out.slice(1, 3).map((b) => [b.open, b.high, b.low, b.close, b.volume]), [[2, 2, 2, 2, 0], [2, 2, 2, 2, 0]]);
  for (let i = 1; i < out.length; i++) assert.equal(out[i].time - out[i - 1].time, 60);
});

test("the live edge runs flat to the current bucket, never past it", () => {
  const out = fillFlat([C(600, 1, 2)], 60, 845);
  assert.deepEqual(out.map((b) => b.time), [600, 660, 720, 780, 840]);
  assert.equal(out.at(-1).close, 2);
  assert.deepEqual(fillFlat([C(600, 1, 2)], 60, 630).map((b) => b.time), [600], "same bucket: nothing added");
});

test("bounded: an old live edge is left alone, and the budget fills the newest gaps first", () => {
  assert.equal(fillFlat([C(0, 1, 1)], 60, 60 * 10_000).length, 1, "edge 10,000 buckets away: not extended");
  assert.equal(fillFlat([C(0, 1, 1)], 60, 60 * 101).length, 1, "edge 101 buckets away (past the 120-bar view's reach): not extended");
  assert.equal(fillFlat([C(0, 1, 1)], 60, 60 * 100).length, 101, "edge 100 buckets away: extended");
  const out = fillFlat([C(0, 1, 1), C(600, 1, 2), C(720, 2, 3)], 60, undefined, 1);
  assert.deepEqual(out.map((b) => b.time), [0, 600, 660, 720], "1 bar of budget: only the newest gap filled");
});

test("no interval, no bars, or already continuous: returned as is", () => {
  const bars = [C(60, 1, 1), C(120, 1, 2)];
  assert.equal(fillFlat(bars, 0), bars);
  assert.deepEqual(fillFlat([], 60), []);
  assert.deepEqual(fillFlat(bars, 60).map((b) => b.time), [60, 120]);
});

test("remembered timeframe: a stored pick finer than the automatic one is skipped, a click on this chart always sticks", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../components/PriceChart.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("const fits = (k: Tf) => tfClicked || (TFS.find((t) => t.k === k)?.s ?? 0) >= (TFS.find((t) => t.k === auto)?.s ?? 0);"));
  assert.ok(src.includes("&& fits(tfPick) ? tfPick : auto;"));
  assert.ok(src.includes("setTfPickState(v); setTfClicked(true);"));
});
