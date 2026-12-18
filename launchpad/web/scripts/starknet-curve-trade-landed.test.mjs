// 2026-12-07 audit H2: the curve trade box put a trade on the chart and the tape at broadcast, and a timed-out one
// stayed up until its 30 s expiry. Owner rule: a trade shows only after its success receipt; "sent" is a status.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { landCurveTrade } from "../components/starknet/curve/curveTradeLanding.ts";

const harness = (states) => {
  const log = [];
  let i = 0;
  const deps = {
    wait: async (tx, ms) => { log.push(`wait:${ms ?? "default"}`); return states[i++] ?? { state: "timeout" }; },
    post: (row) => log.push(`post:${row.txHash}`),
    kick: () => log.push("kick"),
    onLateLanding: () => log.push("late"),
  };
  return { log, deps };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

test("success: the row is posted only after the receipt, then the tape is kicked", async () => {
  const { log, deps } = harness([{ state: "succeeded" }]);
  let built = 0;
  const r = await landCurveTrade("0xabc", () => (built++, { txHash: "0xabc" }), deps);
  assert.equal(r.state, "succeeded");
  assert.deepEqual(log, ["wait:default", "post:0xabc", "kick"]);
  assert.equal(built, 1, "the row is built at the receipt, not at broadcast");
});

test("revert: nothing is ever posted", async () => {
  const { log, deps } = harness([{ state: "reverted", reason: "slippage" }]);
  const r = await landCurveTrade("0xabc", () => ({ txHash: "0xabc" }), deps);
  assert.equal(r.state, "reverted");
  assert.ok(!log.some((x) => x.startsWith("post")));
});

test("timeout: nothing posted now; posted if it lands later, never if it reverts later", async () => {
  let h = harness([{ state: "timeout" }, { state: "succeeded" }]);
  let r = await landCurveTrade("0xabc", () => ({ txHash: "0xabc" }), h.deps);
  assert.equal(r.state, "timeout");
  assert.ok(!h.log.slice(0, 2).some((x) => x.startsWith("post")), "no row at the timeout");
  await tick();
  assert.deepEqual(h.log, ["wait:default", "kick", "wait:600000", "post:0xabc", "kick", "late"]);
  h = harness([{ state: "timeout" }, { state: "reverted" }]);
  r = await landCurveTrade("0xabc", () => ({ txHash: "0xabc" }), h.deps);
  await tick();
  assert.ok(!h.log.some((x) => x.startsWith("post")));
});

test("the trade box uses the landing rule (no post at broadcast, no drop-after-the-fact)", () => {
  const C = readFileSync(new URL("../components/starknet/curve/CurveTrade.tsx", import.meta.url), "utf8");
  assert.match(C, /const r = await landCurveTrade\(tx, \(\) => \(/);
  assert.equal((C.match(/postOptimisticTrades\(/g) ?? []).length, 1, "posted in one place: the landing rule's post");
  assert.doesNotMatch(C, /dropOptimisticTx/);
  // the post sits inside landCurveTrade's deps, after executeStarknet and with no waitStarknetTx between broadcast and post
  const go = C.slice(C.indexOf("const tx = await executeStarknet"), C.indexOf("rememberStarknetToken(address, token)"));
  assert.match(go, /post: \(row\) => postOptimisticTrades\(token, \[row\]\)/);
});
