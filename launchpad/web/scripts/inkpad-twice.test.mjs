// The press that agrees to what a trade costs (lib/inkpad/twice.ts): not the second half of a double tap, and none out of a row of
// hurried taps.
import test from "node:test";
import assert from "node:assert/strict";
import { tooSoon, TWICE_MS } from "../lib/inkpad/twice.ts";

/** Taps at these moments, in ms after the question: those that agree to it. */
const agree = (at) => { const taps = { current: 0 }; return at.filter((t) => !tooSoon(taps, 50_000, 50_000 + t)); };

test("the second half of a double tap agrees to nothing, a press after a moment does", () => {
  assert.deepEqual(agree([0]), []); assert.deepEqual(agree([150]), []); assert.deepEqual(agree([TWICE_MS - 1]), []); assert.deepEqual(agree([TWICE_MS]), [TWICE_MS]); assert.deepEqual(agree([150, 1_500]), [1_500]);
});

test("somebody who taps on and on, or holds the key down, agrees to nothing; a moment without a tap, and the next one does", () => {
  for (const every of [30, 150, 400, 650]) assert.deepEqual(agree(Array.from({ length: 200 }, (_, i) => every * (i + 1))), [], `a tap every ${every} ms`);
  assert.deepEqual(agree([150, 300, 450, 600, 750, 900, 1_700]), [1_700]);
});

test("a tap from before the question does not count against the first one after it", () => {
  const taps = { current: 49_900 }; assert.equal(tooSoon(taps, 50_000, 50_800), false); assert.equal(taps.current, 50_800);
});
