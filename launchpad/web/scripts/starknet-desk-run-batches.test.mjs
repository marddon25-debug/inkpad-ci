// Large bundle runs go in batches (owner 2026-12-12: 50 wallets landed, 100 planned past the 60 s price window and
// every wallet sat out). Pins the split and that each batch is its own trade() with its own review.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../components/bundle/StarknetDesk.tsx", import.meta.url), "utf8");
const body = src.match(/export function runBatches<T>\(legs: readonly T\[\], size: number\): T\[\]\[\] \{([\s\S]*?)\n\}/)[1];
const runBatches = new Function("legs", "size", body);
const ids = (n) => Array.from({ length: n }, (_, i) => i);

test("a run within the batch size is one batch", () => {
  assert.deepEqual(runBatches(ids(40), 40).map((b) => b.length), [40]);
  assert.deepEqual(runBatches(ids(1), 40).map((b) => b.length), [1]);
});
test("a larger run is split evenly, in order, nothing lost or repeated", () => {
  assert.deepEqual(runBatches(ids(100), 40).map((b) => b.length), [34, 34, 32]);
  assert.deepEqual(runBatches(ids(41), 40).map((b) => b.length), [21, 20]);
  assert.deepEqual(runBatches(ids(200), 40).map((b) => b.length), [40, 40, 40, 40, 40]);
  for (const n of [41, 99, 100, 137, 200]) assert.deepEqual(runBatches(ids(n), 40).flat(), ids(n));
});
test("the desk runs each batch through trade() with its own review and stops after a batch that sent nothing", () => {
  assert.match(src, /const RUN_BATCH = 100;/);
  assert.match(src, /const parts = runBatches\(legsIn, RUN_BATCH\);/);
  assert.match(src, /legs: parts\[k\], feeBps, referrer: p\.referrer, slipBps: st\.slipBps, onLeg: p\.onLeg, confirm: p\.confirmFor\(label, st\.side\)/);
  assert.ok(src.includes('if (k < parts.length - 1 && !res.some((r) => r.phase === "done")) {') && /not started\.` \}\); break; \}/.test(src), "a batch that landed nothing stops the rest");
  assert.equal(src.split("p.ad.trade({ token: token.address, side: st.side, legs: legsIn").length - 1, 0, "the whole run is never planned at once");
});
