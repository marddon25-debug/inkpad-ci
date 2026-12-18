import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { readPlanBatch, planBatchLegs, legError, PLAN_BATCH_MAX } = await import("../lib/server/starknet/planBatch.ts");
const A = "0x" + "1".repeat(63), B = "0x2", T = "0x" + "a".repeat(64);
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("input: swap and curve legs pass, junk is refused before any work", () => {
  const legs = readPlanBatch({ legs: [
    { kind: "swap", taker: A, sell: B, buy: T, amount: "1.5", slippageBps: 300 },
    { kind: "curve", taker: A, token: T, side: "sell", amount: "100" },
  ] });
  assert.equal(legs.length, 2);
  assert.equal(legs[1].kind, "curve");
  for (const bad of [null, {}, { legs: [] }, { legs: [{ kind: "swap", taker: "x", sell: B, buy: T, amount: "1" }] },
    { legs: [{ kind: "swap", taker: A, sell: B, buy: T, amount: "-1" }] }, { legs: [{ kind: "swap", taker: A, sell: B, buy: T, amount: "1e9" }] },
    { legs: [{ kind: "curve", taker: A, token: T, side: "hold", amount: "1" }] }, { legs: [{ kind: "send", taker: A }] },
    { legs: [{ kind: "swap", taker: A, sell: B, buy: T, amount: "1", slippageBps: 9_999 }] },
    { legs: Array.from({ length: PLAN_BATCH_MAX + 1 }, () => ({ kind: "swap", taker: A, sell: B, buy: T, amount: "1" })) }]) {
    assert.throws(() => readPlanBatch(bad));
  }
});

test("lanes: order kept, at most `lanes` at once, one throw fails only its own leg", async () => {
  let live = 0, peak = 0;
  const out = await planBatchLegs([1, 2, 3, 4, 5, 6, 7, 8], async (n) => {
    live++; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 5 + (n % 3)));
    live--;
    if (n === 4) throw Object.assign(new Error("no route for that pair right now"), { status: 422 });
    return { ok: true, plan: n * 10 };
  }, 3);
  assert.equal(peak, 3);
  assert.deepEqual(out.map((x) => (x.ok ? x.plan : x.error)), [10, 20, 30, "no route for that pair right now", 50, 60, 70, 80]);
});

test("errors: a 4xx reads as is, a 5xx never leaks its message", () => {
  assert.equal(legError(Object.assign(new Error("amount too small"), { status: 400 })), "amount too small");
  assert.match(legError(new Error("RPC dump with secrets")), /couldn't plan/);
  assert.equal(legError(Object.assign(new Error("shown"), { status: 503, expose: true })), "shown");
});

test("route: rate-limited per IP, gated site-wide, plans each leg with the single routes' own planners", () => {
  const r = read("app/api/starknet/swap/batch/route.ts");
  assert.match(r, /rateLimit\(`sn:planbatch:\$\{ip\}`, 12, 60_000\)/);
  assert.match(r, /rateLimit\(`sn:planbatch:legs:\$\{ip\}`, 600, 60_000\)/);
  assert.match(r, /gateOrWait\("starknet-plan-batch"/);
  assert.match(r, /planCurveTrade\(/);
  assert.match(r, /planWithRetry\(\(\) => planSwap\(/);
  assert.match(r, /readJsonCapped\(req, 64_000\)/);
});

test("clients: the desk and BulkBuy plan through the batch; sends are pooled and only door refusals are re-sent", () => {
  const a = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(a, /await planBatch<Plan>\(/);
  assert.doesNotMatch(a, /postJson<[^>]*>\("\/api\/starknet\/(swap|curve)"/);
  // round 3 (starknet-bundle-v3.test.mjs): the dry-run-ready legs are `go` (reviewed before any send)
  assert.match(a, /(?:const|let) go = ready\.filter\(.*\);/);
  assert.match(a, /await pool\(go, stagger \? 1 : SEND_LANES,/);
  assert.match(a, /if \(refusedAtDoor\(e\) && attempt < 4\)/);
  const b = read("components/starknet/curve/BulkBuy.tsx");
  assert.match(b, /await planBatch<Plan>\(/);
  const c = read("lib/client/starknetPlanBatch.ts");
  assert.match(c, /refusedAtDoor = \(e: unknown\): boolean => \/busy - try again\|-32005\//);
});
