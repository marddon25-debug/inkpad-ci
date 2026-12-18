// The bridge's Layerswap budget (lib/starknet/lsBudget.ts): listings cached stale-while-revalidate with joined loads
// and a size bound, quotes / status reads joined, the server-wide token bucket with a cooldown after Layerswap's 429,
// priority for a transfer's creation and status, and pair limits learned from Layerswap's own answers. No network.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const L = await import("../lib/starknet/lsBudget.ts");

const clock = (t = 1_000_000) => { const c = { t, now: () => c.t }; return c; };
const tick = () => new Promise((r) => setImmediate(r));

test("SwrCache: concurrent first loads join one request", async () => {
  const c = clock();
  const s = new L.SwrCache({ ttlMs: 1000, staleMs: 10_000, max: 5, now: c.now });
  let calls = 0;
  const load = () => new Promise((r) => { calls++; setTimeout(() => r(["x"]), 5); });
  const got = await Promise.all(Array.from({ length: 10 }, () => s.get("k", load)));
  assert.equal(calls, 1);
  assert.ok(got.every((g) => g === got[0]));
});

test("SwrCache: fresh served as is, stale served at once with ONE background refresh, failed refresh keeps stale", async () => {
  const c = clock();
  const s = new L.SwrCache({ ttlMs: 1000, staleMs: 10_000, max: 5, now: c.now });
  let n = 0;
  await s.get("k", async () => `v${++n}`);
  c.t += 500;
  assert.equal(await s.get("k", async () => `v${++n}`), "v1");
  assert.equal(n, 1);
  c.t += 1000; // stale
  let resolve;
  const slow = () => new Promise((r) => { n++; resolve = r; });
  assert.equal(await s.get("k", slow), "v1");
  assert.equal(await s.get("k", slow), "v1");
  assert.equal(n, 2, "one refresh for both callers");
  resolve("v2");
  await tick();
  assert.equal(await s.get("k", async () => "never"), "v2");
  c.t += 2000;
  assert.equal(await s.get("k", async () => { throw new Error("429"); }), "v2", "a failed refresh keeps the stale value");
  await tick();
  assert.equal(s.peek("k"), "v2");
});

test("SwrCache: too old + failing load still answers the last value; nothing held -> the error", async () => {
  const c = clock();
  const s = new L.SwrCache({ ttlMs: 1000, staleMs: 5000, max: 5, now: c.now });
  await s.get("k", async () => "old");
  c.t += 60_000;
  assert.equal(await s.get("k", async () => { throw new Error("busy"); }), "old");
  await assert.rejects(s.get("other", async () => { throw new Error("busy"); }), /busy/);
});

test("SwrCache: bounded (oldest first), and a degraded answer is refreshed within retryMs, not a whole ttl", async () => {
  const c = clock();
  const s = new L.SwrCache({ ttlMs: 600_000, staleMs: 3_600_000, max: 3, now: c.now, degraded: L.isDegraded, retryMs: 60_000 });
  for (const k of ["a", "b", "c", "d"]) await s.get(k, async () => [k]);
  assert.equal(s.size, 3);
  assert.equal(s.peek("a"), undefined);
  await s.get("fb", async () => L.markDegraded(["fallback"]));
  c.t += 30_000;
  let n = 0;
  await s.get("fb", async () => { n++; return ["live"]; });
  assert.equal(n, 0, "still fresh at 30 s");
  c.t += 31_000;
  await s.get("fb", async () => { n++; return ["live"]; });
  await tick();
  assert.equal(n, 1, "refreshed after 61 s");
  assert.deepEqual(s.peek("fb"), ["live"]);
});

test("Joiner: identical calls within ttl join; errors are not kept; bounded", async () => {
  const c = clock();
  const j = new L.Joiner({ ttlMs: 20_000, max: 3, now: c.now });
  let n = 0;
  const a = j.run("q", async () => ++n);
  const b = j.run("q", async () => ++n);
  assert.equal(await a, 1);
  assert.equal(await b, 1);
  c.t += 21_000;
  assert.equal(await j.run("q", async () => ++n), 2);
  const bad = j.run("e", async () => { throw new Error("x"); });
  await assert.rejects(bad);
  await tick();
  assert.equal(await j.run("e", async () => "ok"), "ok");
  for (const k of ["1", "2", "3", "4"]) await j.run(k, async () => k);
  assert.ok(j.size <= 3);
});

test("Budget: spendable calls stop when the bucket is empty, refill over time; priority always passes", () => {
  const c = clock();
  const b = new L.Budget({ perMin: 3, now: c.now });
  assert.ok(b.take("spendable") && b.take("spendable") && b.take("spendable"));
  assert.equal(b.take("spendable"), false);
  assert.equal(b.take("priority"), true, "a transfer's status / creation still goes through");
  c.t += 20_000; // one token back
  assert.equal(b.take("spendable"), true);
  assert.equal(b.take("spendable"), false);
});

test("Budget: Layerswap's 429 starts a cooldown (15 s to 2 min) for spendable calls only", () => {
  const c = clock();
  const b = new L.Budget({ perMin: 600, now: c.now });
  b.cool(1000);
  assert.ok(b.cooling() >= 14_000 && b.cooling() <= 15_000, "at least 15 s");
  assert.equal(b.take("spendable"), false);
  assert.equal(b.take("priority"), true);
  c.t += 15_001;
  assert.equal(b.take("spendable"), true);
  b.cool(10 * 60_000);
  assert.ok(b.cooling() <= 120_000, "at most 2 min");
  b.cool(NaN);
  assert.ok(b.cooling() > 0);
});

test("budgetPerMin: 120 keyless, 600 with a key, override 10-2000 only", () => {
  assert.equal(L.budgetPerMin(false), 120);
  assert.equal(L.budgetPerMin(true), 600);
  assert.equal(L.budgetPerMin(false, "300"), 300);
  assert.equal(L.budgetPerMin(false, "5"), 120);
  assert.equal(L.budgetPerMin(true, "99999"), 600);
  assert.equal(L.budgetPerMin(false, "abc"), 120);
});

test("laneOf: creating a swap and reading one are priority, everything else is spendable", () => {
  assert.equal(L.laneOf("/swaps", "POST"), "priority");
  assert.equal(L.laneOf("/swaps/0b6b8f9e-2c8e-4b8e-9a4e-1c2d3e4f5a6b"), "priority");
  assert.equal(L.laneOf("/quote?x=1"), "spendable");
  assert.equal(L.laneOf("/networks"), "spendable");
  assert.equal(L.laneOf("/destinations?source_network=STARKNET_MAINNET"), "spendable");
  assert.equal(L.laneOf("/swaps/../networks"), "spendable");
});

test("limitVerdict: a learned min / max answers without a request; unknown passes", () => {
  assert.deepEqual(L.limitVerdict(0.5, { min: 1 }), { code: "LESS_THAN_MIN_ERROR", limit: 1 });
  assert.deepEqual(L.limitVerdict(5000, { max: 1000 }), { code: "GREATER_THAN_MAX_ERROR", limit: 1000 });
  assert.equal(L.limitVerdict(10, { min: 1, max: 1000 }), null);
  assert.equal(L.limitVerdict(10, undefined), null);
});
