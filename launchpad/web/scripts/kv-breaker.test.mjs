// One shared circuit breaker for every Upstash caller (2026-12-05: prod answered "Your database has been temporarily
// rate-limited" to every command while the watchers, the warmer and the snapshot writers kept sending). lib/server/kv.ts
// is loaded against a fake Upstash (global fetch stubbed) so the test sees every request that would leave the machine.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export{}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

process.env.KV_REST_API_URL = "https://kv.example.test";
process.env.KV_REST_API_TOKEN = "test-token";
const store = new Map();
let mode = "ok"; // "ok" | "limited429" | "limitedBody" | "down"
let sent = 0;
globalThis.fetch = async (_url, init) => {
  sent++;
  const cmd = JSON.parse(init.body);
  if (mode === "limited429") return new Response("Your database has been temporarily rate-limited", { status: 429 });
  if (mode === "limitedBody") return Response.json({ error: "ERR max requests limit exceeded. Limit: 500000" });
  if (mode === "down") throw new Error("socket hang up");
  if (cmd[0] === "GET") return Response.json({ result: store.get(cmd[1]) ?? null });
  if (cmd[0] === "MGET") return Response.json({ result: cmd.slice(1).map((k) => store.get(k) ?? null) });
  if (cmd[0] === "SET") { store.set(cmd[1], cmd[2]); return Response.json({ result: "OK" }); }
  return Response.json({ result: 1 });
};
const kv = await import("../lib/server/kv.ts");
assert.equal(kv.KV_ENABLED, true);

const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;
const reset = () => { kv.kvBreakerState(true); mode = "ok"; sent = 0; };

test("a rate-limit answer opens the breaker: further commands fail locally, without a request", async () => {
  reset();
  mode = "limited429";
  await assert.rejects(kv.kvSave("a:1", { x: 1 }));
  assert.equal(sent, 1);
  for (let i = 0; i < 50; i++) await assert.rejects(kv.kvSave(`a:${i}`, i));
  assert.equal((await kv.kvRead("b:1", "fallback")).read, false);
  await assert.rejects(kv.kvMutate("c:1", () => 0, (n) => ({ next: n + 1, result: n })));
  assert.equal(sent, 1, "nothing reached the store while the breaker was open");
  assert.ok(kv.kvBreakerState().skipped >= 52);
});

test("an error naming the limit in an HTTP-200 body opens it too", async () => {
  reset();
  mode = "limitedBody";
  await assert.rejects(kv.kvSave("a:1", 1));
  await assert.rejects(kv.kvSave("a:2", 2));
  assert.equal(sent, 1);
});

test("after the window ONE command probes; still limited doubles the window, an answer closes it", async () => {
  reset();
  mode = "limited429";
  await assert.rejects(kv.kvSave("p:1", 1));
  const w1 = kv.kvBreakerState().windowMs;
  assert.equal(w1, 10_000);
  clock += w1 + 1;
  await assert.rejects(kv.kvSave("p:2", 2)); // the probe: still limited
  assert.equal(sent, 2);
  assert.equal(kv.kvBreakerState().windowMs, 20_000, "doubled");
  clock += 20_001;
  mode = "ok";
  // concurrent callers at the probe: one request goes out, the rest fail fast until it answers
  const results = await Promise.allSettled([kv.kvSave("p:3", 3), kv.kvSave("p:4", 4), kv.kvSave("p:5", 5)]);
  assert.equal(sent, 3, "exactly one probe request");
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(kv.kvBreakerState().windowMs, 0, "closed after an answer");
  await kv.kvSave("p:6", 6);
  assert.equal(sent, 4, "closed: commands flow again");
});

test("the window is capped at 5 minutes", async () => {
  reset();
  mode = "limited429";
  for (let i = 0; i < 12; i++) {
    await assert.rejects(kv.kvSave("cap", i));
    clock += kv.kvBreakerState().windowMs + 1;
  }
  assert.equal(kv.kvBreakerState().windowMs, 300_000);
});

test("an ordinary network error does NOT open the breaker (it is not the store pushing back)", async () => {
  reset();
  mode = "down";
  await assert.rejects(kv.kvSave("n:1", 1));
  await assert.rejects(kv.kvSave("n:2", 2));
  assert.equal(sent, 2);
  assert.equal(kv.kvBreakerState().windowMs, 0);
});

test("kvLoadMany reads every key in ONE command, and serves fresh cached keys without one", async () => {
  reset();
  store.set("m:a", JSON.stringify([1])); store.set("m:c", JSON.stringify([3]));
  const keys = ["m:a", "m:b", "m:c", "m:d"];
  assert.deepEqual(await kv.kvLoadMany(keys, []), [[1], [], [3], []]);
  assert.equal(sent, 1, "one MGET, not four GETs");
  assert.deepEqual(await kv.kvLoadMany(keys, []), [[1], [], [3], []]);
  assert.equal(sent, 1, "all four cached");
  clock += 10_000;
  mode = "limited429";
  assert.deepEqual(await kv.kvLoadMany(keys, ["fb"]), [[1], [], [3], []], "store refused: the last copies");
});

test("a failed read hands back this process's last copy (read: false), not the empty fallback", async () => {
  reset();
  await kv.kvSave("thread:1", ["hello"]);
  clock += 10_000; // past the 3 s cache: the next read goes to the store
  mode = "limited429";
  const got = await kv.kvRead("thread:1", []);
  assert.equal(got.read, false, "still reported as unread");
  assert.deepEqual(got.v, ["hello"], "the last copy, not []");
  assert.deepEqual(await kv.kvLoad("never:seen", ["fallback"]), ["fallback"], "no copy: the fallback as before");
  Date.now = realNow;
});
