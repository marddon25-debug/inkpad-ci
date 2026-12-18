// A Starknet token page's full read never waits on the market read for good (lib/starknet/marketDeadline.ts).
// 2026-12-12: STARKPERPS's page stayed on its quick partial copy ("SYNCING", no trades) for 25+ min while a fresh
// process built it in ~11 s: computeStarknet awaited tokenMarket() with no deadline, and a market flight that never
// settled pinned the token's whole terminal compute. Past SN_MARKET_WAIT_MS the page is built without it (a launch's
// own read gives its trades), and a full read that fails is logged instead of silently serving the partial copy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const D = await import("../lib/starknet/marketDeadline.ts");

test("a read that never settles answers null at the deadline, and says so once", async () => {
  let late = 0;
  const t0 = Date.now();
  const v = await D.withinOrNull(new Promise(() => {}), 40, () => late++);
  assert.equal(v, null);
  assert.ok(Date.now() - t0 >= 35, "waited for the deadline");
  assert.equal(late, 1);
});

test("an answer in time is the answer; a failure is null; neither calls onLate", async () => {
  let late = 0;
  assert.deepEqual(await D.withinOrNull(Promise.resolve({ trades: 5 }), 1_000, () => late++), { trades: 5 });
  assert.equal(await D.withinOrNull(Promise.reject(new Error("unread")), 1_000, () => late++), null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(late, 0);
});

test("a throwing log hook never fails the read", async () => {
  assert.equal(await D.withinOrNull(new Promise(() => {}), 10, () => { throw new Error("log down"); }), null);
});

test("the log limiter: once per key per window", () => {
  const once = D.logLimiter(60_000);
  assert.equal(once("a"), true);
  assert.equal(once("a"), false);
  assert.equal(once("b"), true);
});

test("the deadline sits above a cold market read and well under the page's 6 h stale window", () => {
  assert.ok(D.SN_MARKET_WAIT_MS >= 15_000 && D.SN_MARKET_WAIT_MS <= 60_000);
});

test("computeStarknet waits on the market read through the deadline; liveStarknet logs a failed full read", () => {
  const src = readFileSync(WEB + "lib/server/terminal.ts", "utf8");
  const body = src.slice(src.indexOf("async function computeStarknet("), src.indexOf("async function computeSolana("));
  // (2026-12-14: the wait is SN_MARKET_WAIT_MS, or SN_MARKET_COOL_WAIT_MS for a token whose read was late lately:
  // marketWaitPlan, scripts/sn-bg-lane-shed.test.mjs)
  assert.match(body, /: withinOrNull\(tokenMarket\(address, EXTRA_QUOTES\), plan\.ms,/);
  assert.match(body, /const plan = marketWaitPlan\(/);
  assert.doesNotMatch(body, /const tmP = tokenMarket\(/, "no unbounded wait on the market read");
  const live = src.slice(src.indexOf("async function liveStarknet("), src.indexOf("const QUICK_WAIT_MS"));
  assert.match(live, /const keep = full\.catch\(\(e\) => \(snLogOnce\(/);
});
