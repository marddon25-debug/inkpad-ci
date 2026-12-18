// lib/lruMap.ts: the size bound + LRU eviction behind the 2026-12-07 perf-audit cache caps.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { LruMap } = await import("../lib/lruMap.ts");

test("never holds more than max entries; the least recently used goes first", () => {
  const m = new LruMap(3);
  m.set("a", 1).set("b", 2).set("c", 3);
  assert.equal(m.get("a"), 1); // a is now the most recent
  m.set("d", 4);
  assert.equal(m.size, 3);
  assert.equal(m.has("b"), false, "b was the least recently used");
  assert.deepEqual([...m.keys()], ["c", "a", "d"]);
});

test("re-setting a key refreshes it; a miss is undefined and changes nothing", () => {
  const m = new LruMap(2);
  m.set("a", 1).set("b", 2).set("a", 9).set("c", 3);
  assert.deepEqual([...m.entries()], [["a", 9], ["c", 3]]);
  assert.equal(m.get("zz"), undefined);
  assert.equal(m.size, 2);
});

test("is a Map (drop-in) and a bound below 1 is 1", () => {
  const m = new LruMap(0);
  assert.ok(m instanceof Map);
  m.set(1, "x").set(2, "y");
  assert.deepEqual([...m.keys()], [2]);
});
