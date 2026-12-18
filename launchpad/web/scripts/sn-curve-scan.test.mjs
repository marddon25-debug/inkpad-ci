// The curve pad's trade stream never re-reads the chain from block 0 (2026-12-09). A token page asks for the stream of
// ANY token, and $STARKPAD's is always on: it is not a curve launch, so its `hi` stayed "0" and every run read the
// pad's Trade events from block 0 to the head: ~1,900 sequential getEvents pages of 10,000 blocks, 33 minutes on the
// shared background RPC lane (measured on the live server), then the same again, for good. Pinned here:
//  1. a token that is not a curve launch is not scanned at all; a launch is never read below its Created block;
//  2. an empty complete read still moves `hi` up to the head, so the next read is one page; `hi` never goes down;
//  3. the indexer uses both rules (source pin).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const L = await import(WEB + "lib/starknet/tapeLive.ts");

test("not a curve launch: no scan; a launch: never below its Created block", () => {
  assert.equal(L.curveScanPlan("0", undefined), null, "the $STARKPAD case: hi \"0\", not in the index");
  assert.equal(L.curveScanPlan("", undefined), null);
  assert.equal(L.curveScanPlan("19119382", undefined), null, "not in the index now: nothing to read");
  assert.equal(L.curveScanPlan("0", 0), null);
  assert.deepEqual(L.curveScanPlan("", 16_500_000), { from: 16_500_000, first: true });
  assert.deepEqual(L.curveScanPlan("0", 16_500_000), { from: 16_500_000, first: true }, "\"0\" is \"never read\", not block 0");
  assert.deepEqual(L.curveScanPlan(undefined, 16_500_000), { from: 16_500_000, first: true });
  assert.deepEqual(L.curveScanPlan("19119382", 16_500_000), { from: 19_119_382, first: false });
  assert.deepEqual(L.curveScanPlan("5", 16_500_000), { from: 16_500_000, first: false }, "a stored hi under the launch block is lifted to it");
});

test("hi moves up after an empty complete read, and never down", () => {
  // no trades, complete read, head known: the next read starts near the head (one page), not at the launch block
  assert.equal(L.curveNextHi(16_500_000, [], true, 19_209_000), 19_208_980);
  // trades found: the newest trade's block or the head mark, whichever is higher
  assert.equal(L.curveNextHi(19_119_380, [19_119_382, 19_119_381], true, 19_209_000), 19_208_980);
  assert.equal(L.curveNextHi(19_119_380, [19_208_999], true, 19_209_000), 19_208_999);
  // a read cut at the page cap is not the whole range: resume at the newest trade read
  assert.equal(L.curveNextHi(16_500_000, [16_600_000, 16_700_000], false, 19_209_000), 16_700_000);
  // head unknown (the watch has not read one yet): as before
  assert.equal(L.curveNextHi(16_500_000, [], true, 0), 16_500_000);
  assert.equal(L.curveNextHi(19_208_990, [], true, 19_209_000), 19_208_990, "never down");
  // pages per read: from the launch block ~271, from the head mark 1
  const pages = (from, head) => Math.ceil((head - from + 1) / 10_000);
  assert.equal(pages(16_500_000, 19_209_000), 271);
  assert.equal(pages(L.curveNextHi(16_500_000, [], true, 19_209_000), 19_209_010), 1);
});

test("the indexer's curve run uses the rules", () => {
  const src = readFileSync(WEB + "lib/server/tradeIndexer.ts", "utf8");
  const run = src.slice(src.indexOf("async function runCurve"), src.indexOf("async function curveLiveTrades"));
  assert.match(run, /curveScanPlan\(st\.hi, entry\?\.block\)/);
  assert.match(run, /if \(!plan\) \{[\s\S]*?return Date\.now\(\) \+/, "no plan: no read");
  assert.match(run, /curveNextHi\(from, list\.map\(\(t\) => t\.block\), list\.length < 5_000, headBefore\)/);
  assert.doesNotMatch(run, /from = e\?\.block \?\? 0/, "the block-0 fallback is gone");
  const plan = run.indexOf("curveScanPlan("), read = run.indexOf("curveTrades(st.token");
  assert.ok(plan > 0 && read > plan, "the plan is made before the read");
});
