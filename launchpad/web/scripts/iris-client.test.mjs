// lib/server/iris.ts: concurrent identical Iris GETs cost one call; distinct calls are paced to IRIS_RPS so two
// machines stay under Circle's ~35 req/s per-IP lockout.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
process.env.IRIS_RPS = "10";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { irisFetch } = await import("../lib/server/iris.ts");

test("50 viewers of one transfer = 1 Iris call; 30 distinct calls take ~2 s at 10/s", async () => {
  const calls = [];
  globalThis.fetch = async (url) => { calls.push([url, Date.now()]); return new Response(JSON.stringify({ messages: [] }), { status: 200 }); };
  const same = await Promise.all(Array.from({ length: 50 }, () => irisFetch("https://iris/v2/messages/0?transactionHash=0xa")));
  assert.equal(calls.length, 1);
  assert.ok(same.every((r) => r.status === 200));
  assert.deepEqual(await same[7].json(), { messages: [] });
  calls.length = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 30 }, (_, i) => irisFetch(`https://iris/v2/messages/0?transactionHash=0x${i}b`)));
  const ms = Date.now() - t0;
  assert.equal(calls.length, 30);
  assert.ok(ms >= 2_000 && ms < 4_500, `paced: ${ms} ms`);
  // never more than RPS + burst (10 + 3) in any 1 s window
  for (const [, t] of calls) assert.ok(calls.filter(([, u]) => u >= t && u < t + 1000).length <= 13);
});

test("a 429 is not cached", async () => {
  let n = 0;
  globalThis.fetch = async () => { n++; return new Response("{}", { status: n === 1 ? 429 : 200 }); };
  assert.equal((await irisFetch("https://iris/v2/burn/x")).status, 429);
  assert.equal((await irisFetch("https://iris/v2/burn/x")).status, 200);
});
