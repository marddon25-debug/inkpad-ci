// The approval read-back (lib/client/settledAllowance.ts): a stale read just after the receipt is read again, a real
// mismatch is still reported, and a node that never answers is an error, not a pass.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { settledAllowance } = await import("../lib/client/settledAllowance.ts");
const noSleep = async () => {};
const seq = (vals) => { let i = 0; const f = async () => { const v = vals[Math.min(i++, vals.length - 1)]; if (v instanceof Error) throw v; return v; }; f.calls = () => i; return f; };

test("a fresh node: one read, no wait", async () => {
  const r = seq([5n]);
  assert.equal(await settledAllowance(r, 5n, 12, 500, noSleep), 5n);
  assert.equal(r.calls(), 1);
});
test("a stale node: the old allowance twice, then the approved amount", async () => {
  const r = seq([0n, 0n, 7n]);
  assert.equal(await settledAllowance(r, 7n, 12, 500, noSleep), 7n);
  assert.equal(r.calls(), 3);
});
test("a read that fails is read again", async () => {
  const r = seq([new Error("header not found"), 9n]);
  assert.equal(await settledAllowance(r, 9n, 12, 500, noSleep), 9n);
});
test("a real mismatch is returned after every try, for the caller to refuse", async () => {
  const r = seq([3n]);
  assert.equal(await settledAllowance(r, 4n, 5, 500, noSleep), 3n);
  assert.equal(r.calls(), 5);
});
test("the reset-to-zero step of a two-step approval settles on zero", async () => {
  const r = seq([10n, 0n]);
  assert.equal(await settledAllowance(r, 0n, 12, 500, noSleep), 0n);
});
test("a node that never answers is an error", async () => {
  await assert.rejects(settledAllowance(seq([new Error("down")]), 1n, 3, 500, noSleep), /Could not read the token's allowance/);
});
test("the waits are spaced by the gap", async () => {
  const waits = [];
  await settledAllowance(seq([0n, 0n, 1n]), 1n, 12, 500, async (ms) => { waits.push(ms); });
  assert.deepEqual(waits, [500, 500]);
});
