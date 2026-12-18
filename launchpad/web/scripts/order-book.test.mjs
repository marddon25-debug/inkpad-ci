// The event-driven order watcher's pure parts (lib/live/orderBook.ts, lib/live/arcSwapPrice.ts):
// sharded index diffs, the per-token mirror, the write decision, the Swap-log price, and the
// O(events) cost at 10k open orders.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { OrderBook, shardOf, changedShards, diffShard, decide, mustWrite, INDEX_SHARDS, PEAK_WRITE_MS } = await import("../lib/live/orderBook.ts");
const { priceFromSwapLog } = await import("../lib/live/arcSwapPrice.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");
const { arcV4Price, arcV4ClampSqrt } = await import("../lib/arcV4Math.ts");
const { ARC_V4_SWAP_TOPIC } = await import("../lib/server/arcV4Events.ts");

const hex = (n, w = 40) => "0x" + n.toString(16).padStart(w, "0");
const base = (maker, token) => ({ maker, chain: "arc-mainnet", token, symbol: "T", amount: "100", slippageBps: 300 });

test("shards are stable, spread, and in range", () => {
  const seen = new Array(INDEX_SHARDS).fill(0);
  for (let i = 0; i < 10_000; i++) {
    const e = `arc-mainnet|${hex(i)}`;
    const n = shardOf(e);
    assert.equal(n, shardOf(e));
    assert.ok(n >= 0 && n < INDEX_SHARDS);
    seen[n]++;
  }
  // every shard used, none more than 2x the mean
  for (const c of seen) assert.ok(c > 0 && c < (10_000 / INDEX_SHARDS) * 2, `shard load ${c}`);
});

test("a sync reads only what moved", () => {
  assert.deepEqual(changedShards(null, [1, 2]), [0, 1]);
  assert.deepEqual(changedShards([1, 2], [1, 3]), [1]);
  const e1 = "arc-mainnet|0x1", e2 = "arc-mainnet|0x2";
  const n = shardOf(e1);
  const mirror = new Map([[e1, 5]]);
  if (shardOf(e2) === n) mirror.set(e2, 1);
  const { load, drop } = diffShard(mirror, { [e1]: 6 }, n);
  assert.deepEqual(load, [e1]);
  assert.deepEqual(drop, shardOf(e2) === n ? [e2] : []);
  assert.deepEqual(diffShard(new Map([[e1, 6]]), { [e1]: 6 }, n).load, []);
});

test("the mirror indexes armed orders by token and forgets the rest", () => {
  const b = new OrderBook();
  const T1 = hex(0xaa), T2 = hex(0xbb), M = hex(1);
  const a = newCondition({ ...base(M, T1), side: "sell", kind: "stop", limitPrice: 1 }, 0);
  const c = newCondition({ ...base(M, T2), side: "sell", kind: "stop", limitPrice: 1 }, 0);
  c.status = "done";
  b.set(`arc-mainnet|${M}`, [a, c], 7);
  assert.deepEqual(b.walletsFor("arc-mainnet", T1), [`arc-mainnet|${M}`]);
  assert.deepEqual(b.walletsFor("arc-mainnet", T2), []);
  assert.equal(b.armed, 1);
  assert.equal(b.revs().get(`arc-mainnet|${M}`), 7);
  b.set(`arc-mainnet|${M}`, [c]);
  assert.deepEqual(b.walletsFor("arc-mainnet", T1), []);
  assert.equal(b.revs().get(`arc-mainnet|${M}`), 7, "rev kept when not given");
  b.drop(`arc-mainnet|${M}`);
  assert.equal(b.wallets.size, 0);
});

test("write decision: fires and expiries always, trailing peaks throttled", () => {
  const T = hex(0xaa), M = hex(1);
  const stop = newCondition({ ...base(M, T), side: "sell", kind: "stop", limitPrice: 0.9 }, 0);
  assert.equal(decide([stop], T, { price: 1, mcap: 1e9 }, 1).fire, false);
  const d = decide([stop], T, { price: 0.89, mcap: 0.89e9 }, 1);
  assert.equal(d.fire, true);
  assert.equal(stop.status, "armed", "decide never mutates the mirror");
  assert.equal(mustWrite(d, { peakWrittenAt: 0 }, 1), true);
  // another token's price never fires this order
  assert.equal(decide([stop], hex(0xbb), { price: 0.1, mcap: 1e8 }, 1).fire, false);
  const trail = newCondition({ ...base(M, T), side: "sell", kind: "trailing", trail: 10 }, 0, 1);
  const up = decide([trail], T, { price: 1.5, mcap: 1.5e9 }, 10);
  assert.equal(up.peak, true);
  assert.equal(mustWrite(up, { peakWrittenAt: 0 }, 10_000), true);
  assert.equal(mustWrite(up, { peakWrittenAt: 10_000 - PEAK_WRITE_MS + 1 }, 10_000), false);
  const exp = newCondition({ ...base(M, T), side: "sell", kind: "stop", limitPrice: 0.5, durationMs: 3_600_000 }, 0);
  assert.equal(decide([exp], null, undefined, 3_600_001).expire, true);
});

test("Swap log price equals the pool-read price (same clamp, same side)", () => {
  const poolId = "0x" + "ab".repeat(32);
  const pool = { token: hex(0xaa), lower: -887220, upper: 887220, t0: false };
  const sqrt = 79228162514264337593543950336n * 3n / 1000n; // a launcher-like low price
  const word = (v) => (BigInt.asUintN(256, v)).toString(16).padStart(64, "0");
  const data = "0x" + [word(-5n), word(7n), word(sqrt), word(123n), word(0n), word(10000n)].join("");
  const log = { topics: [ARC_V4_SWAP_TOPIC, poolId, hex(1, 64)], data, blockNumber: "0x10", logIndex: "0x2", transactionHash: "0x" + "1".repeat(64) };
  const p = priceFromSwapLog(log, new Map([[poolId, pool]]), "test", 5);
  const want = arcV4Price(arcV4ClampSqrt(sqrt, pool.lower, pool.upper), pool.t0);
  assert.ok(p && want > 0);
  assert.equal(p.priceUsd, want);
  assert.equal(p.mcapUsd, want * 1e9);
  assert.equal(p.block, 16);
  assert.equal(p.logIndex, 2);
  assert.equal(priceFromSwapLog({ ...log, topics: [ARC_V4_SWAP_TOPIC, "0x" + "cd".repeat(32)] }, new Map([[poolId, pool]]), "t"), null, "unknown pool");
  assert.equal(priceFromSwapLog({ ...log, removed: true }, new Map([[poolId, pool]]), "t"), null, "reorged out");
});

test("10k open orders: a price event costs O(that token's orders), not O(all orders)", () => {
  const b = new OrderBook();
  const tokens = Array.from({ length: 500 }, (_, i) => hex(0x1000 + i));
  // 10,000 orders over 2,000 wallets x 5 orders, spread over 500 tokens
  for (let w = 0; w < 2_000; w++) {
    const M = hex(0x10_0000 + w);
    const orders = Array.from({ length: 5 }, (_, k) => newCondition({ ...base(M, tokens[(w * 5 + k) % 500]), side: "sell", kind: "stop", limitPrice: 0.5 }, 0));
    b.set(`arc-mainnet|${M}`, orders);
  }
  assert.equal(b.armed, 10_000);
  const t0 = performance.now();
  let fires = 0;
  for (let i = 0; i < 1_000; i++) {
    const t = tokens[i % 500];
    for (const e of b.walletsFor("arc-mainnet", t)) if (decide(b.wallets.get(e).orders, t, { price: 0.4, mcap: 4e8 }, 1).fire) fires++;
  }
  const perEvent = (performance.now() - t0) / 1_000;
  assert.ok(fires > 0);
  assert.ok(perEvent < 5, `per event ${perEvent.toFixed(3)} ms`);
  console.log(`# 10k orders: ${perEvent.toFixed(3)} ms per price event (${b.walletsFor("arc-mainnet", tokens[0]).length} wallets on the token)`);
});
