// The trade box's figure and the floor a trade is signed with: node --test scripts/inkpad-quote.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

const { heldFloor, isPriceMoved, afterFailedReading, widestStep, KEEP_MS, LAP_MS } = await import("../lib/inkpad/liveQuote.ts");
const less = (x, bps) => (x * BigInt(10_000 - bps)) / 10_000n;

test("the price held: the floor is the fresh one, never under what was shown", () => {
  assert.equal(heldFloor(1000n, less(1000n, 100), less(1000n, 100)), 990n);
  assert.equal(heldFloor(1200n, less(1200n, 100), 990n), 1188n); // it rose: the tighter, fresh floor
  assert.equal(heldFloor(995n, less(995n, 100), 990n), 990n); // it slipped a little: what the page promised still holds
});
test("less than the least that was shown: not sent", () => {
  assert.throws(() => heldFloor(989n, less(989n, 100), 990n), (e) => isPriceMoved(e) && /price moved/i.test(e.message));
  assert.throws(() => heldFloor(1n, 0n, 990n), isPriceMoved);
  assert.equal(heldFloor(990n, less(990n, 100), 990n), 990n); // exactly the least is what was agreed to
});
test("pressed before any figure was shown: nothing was promised", () => {
  for (const seen of [undefined, 0n]) assert.equal(heldFloor(5n, 4n, seen), 4n);
});
test("another error is not a moved price", () => {
  for (const e of [new Error("The price moved"), null, undefined, "PriceMoved", {}]) assert.equal(isPriceMoved(e), false);
});
test("Auto slippage hears the widest step of the last half minute, then forgets it", () => {
  const steps = [{ at: 0, bps: 240 }, { at: 5_000, bps: 0 }, { at: 10_000, bps: 35 }];
  assert.equal(widestStep([], 0), 0); assert.equal(widestStep(steps, 12_000), 240); assert.equal(widestStep(steps, 31_000), 35); assert.equal(widestStep(steps, 60_000), 0);
});
test("one missed reading leaves the figure, a dead line does not", () => {
  assert.equal(afterFailedReading(LAP_MS), "keep"); assert.equal(afterFailedReading(KEEP_MS), "say"); assert.equal(afterFailedReading(null), "say");
});
