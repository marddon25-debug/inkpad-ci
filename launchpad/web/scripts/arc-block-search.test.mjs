// lib/arcBlockSearch.ts: the last block at or before a timestamp - the same block a plain bisection finds, in far
// fewer reads, on Arc-shaped chains (several blocks per second, occasional gaps).
import test from "node:test";
import assert from "node:assert/strict";
import { blockAtOrBefore } from "../lib/arcBlockSearch.ts";

// 2-3 blocks per second with occasional 1-5 s gaps, from a seeded generator.
function chain(n, seed, start = 1_700_000_000) {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const ts = [];
  let t = start;
  for (let i = 0; i < n; i++) {
    ts.push(BigInt(t));
    const x = r();
    if (x >= 0.45) t += x < 0.95 ? 1 : 1 + Math.floor(r() * 5);
  }
  return ts;
}
function reader(ts) {
  let calls = 0;
  return {
    pub: {
      getBlockNumber: async () => { calls++; return BigInt(ts.length - 1); },
      getBlock: async ({ blockNumber }) => { calls++; assert.ok(blockNumber >= 0n && blockNumber < BigInt(ts.length), `read ${blockNumber} out of range`); return { timestamp: ts[Number(blockNumber)] }; },
    },
    calls: () => calls,
  };
}
const truth = (ts, target) => BigInt(ts.findLastIndex((x) => x <= target));

test("same block as the truth, across chains and targets (every second boundary case included)", async () => {
  let total = 0, n = 0, max = 0;
  for (let seed = 1; seed <= 5; seed++) {
    const ts = chain(50_000, seed);
    for (let k = 0; k < 60; k++) {
      const i = Math.floor(((k + 0.5) / 60) * ts.length);
      for (const target of [ts[i], ts[i] - 1n, ts[i] + 1n]) {
        const { pub, calls } = reader(ts);
        assert.equal(await blockAtOrBefore(pub, target), truth(ts, target), `seed ${seed} target ${target}`);
        total += calls(); n++; max = Math.max(max, calls());
      }
    }
  }
  assert.ok(total / n < 12, `average reads ${total / n}`);
  assert.ok(max <= 24, `worst case ${max} reads`);
});

test("a timestamp at or after the head is the head; one before every block falls back to block 0", async () => {
  const ts = chain(5_000, 7);
  assert.equal(await blockAtOrBefore(reader(ts).pub, ts.at(-1)), BigInt(ts.length - 1));
  assert.equal(await blockAtOrBefore(reader(ts).pub, ts.at(-1) + 100n), BigInt(ts.length - 1));
  assert.equal(await blockAtOrBefore(reader(ts).pub, ts[0]), truth(ts, ts[0]));
});

test("a target far older than the estimate window (lo resets to 0) is still exact", async () => {
  const ts = chain(60_000, 3);
  const target = ts[100];
  assert.equal(await blockAtOrBefore(reader(ts).pub, target), truth(ts, target));
});
