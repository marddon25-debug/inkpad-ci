// The live tape's update (lib/client/liveTrades.ts mergeLiveAnswer). The token page's trades route answers the whole
// window from `since` (authoritative): a multi-chain token's remote fill is first a pending row, then its replay's row
// (same key, new content), and a replay once answered unmerged (the keeper as trader) must not stay beside its fill.
// Found by a reproducing review (2026-10-31): the add-only update kept both.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { mergeLiveAnswer } = await import("../lib/client/liveTrades.ts");
const key = (t) => `${t.tx}:${t.trader}`;
const time = (t) => t.time;

test("authoritative: a replay answered once as the keeper's trade is dropped when the next answer has the merged fill", () => {
  const prev = [{ time: 900, tx: "0xold", trader: "0xa" }, { time: 1010, tx: "0xreplay", trader: "0xkeeper" }];
  const got = [{ time: 1008, tx: "0xfill", trader: "0xtaker", fromChain: 46630, homeTx: "0xreplay" }];
  const out = mergeLiveAnswer(prev, got, 1000, key, time, true);
  assert.deepEqual(out.map((t) => t.tx), ["0xold", "0xfill"]);
});

test("authoritative: the pending row is replaced by the same key's replayed row (not kept forever)", () => {
  const prev = [{ time: 1008, tx: "0xfill", trader: "0xtaker", pending: true }];
  const got = [{ time: 1008, tx: "0xfill", trader: "0xtaker", homeTx: "0xreplay" }];
  const out = mergeLiveAnswer(prev, got, 1000, key, time, true);
  assert.equal(out.length, 1);
  assert.equal(out[0].pending, undefined);
  assert.equal(out[0].homeTx, "0xreplay");
});

test("not authoritative (other feeds): add-only, the first row with a key stays", () => {
  const prev = [{ time: 1008, tx: "0xfill", trader: "0xtaker", pending: true }];
  const got = [{ time: 1008, tx: "0xfill", trader: "0xtaker" }, { time: 1012, tx: "0xb", trader: "0xb" }];
  const out = mergeLiveAnswer(prev, got, 1000, key, time, false);
  assert.deepEqual(out.map((t) => [t.tx, !!t.pending]), [["0xfill", true], ["0xb", false]]);
  assert.equal(mergeLiveAnswer(prev, [], 1000, key, time, false), prev, "nothing new: the same list (no re-render)");
});
