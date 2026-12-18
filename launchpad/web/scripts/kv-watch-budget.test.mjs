// KV budget of an IDLE order watcher (2026-12-05, Upstash rate-limited prod). The Starknet and Sui watchers are
// lib/live/shardWatch.ts; with no order anywhere they used to read the revs blob every second, every one of the 32
// shards every minute and the legacy index every 10 s: ~98 commands a minute each, around the clock.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { ShardWatch } = await import("../lib/live/shardWatch.ts");

test("an idle Starknet/Sui watcher costs under 25 KV commands a minute (was ~98)", async () => {
  let clock = 1_000_000, calls = 0;
  const store = {
    mutate: async (_k, empty, apply) => { calls++; return apply(empty()).result; },
    load: async (_k, fb) => { calls++; return fb; },
  };
  const w = new ShardWatch(store, {
    prefix: "t:cond2", legacyIndexKey: "t:cond-index", walletKey: (e) => `t:cond:${e}`, legacyEntry: (r) => r,
    price: async () => null, now: () => clock,
  });
  const MIN = 30;
  for (let s = 0; s < MIN * 60; s++) { clock += 1_000; await w.tick(); await new Promise((r) => setImmediate(r)); }
  const perMin = calls / MIN;
  assert.ok(perMin < 25, `${perMin.toFixed(1)} commands/min`);
  assert.ok(perMin > 5, `${perMin.toFixed(1)} commands/min: the watcher still syncs (revs + full scan)`);
});
