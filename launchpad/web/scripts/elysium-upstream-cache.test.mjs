// The market proxy's shared upstream cache (lib/elysium/upstreamCache.ts; 2026-11-08 elyspad-api CPU-throttling outage).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
// the route imports next/server: resolve it the way arc-allocation-permit.test.mjs does
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { UpstreamCache } = await import("../lib/elysium/upstreamCache.ts");

const clock = () => { let t = 1_000_000; const f = () => t; f.add = (ms) => { t += ms; }; return f; };
const ok = (body) => async () => ({ status: 200, body });

test("upstream cache: 50 viewers asking at once cost ONE upstream read; reused within the TTL, read again after", async () => {
  const c = new UpstreamCache(), now = clock();
  let reads = 0;
  const fetcher = async () => { reads++; await new Promise((r) => setTimeout(r, 20)); return { status: 200, body: `v${reads}` }; };
  const all = await Promise.all(Array.from({ length: 50 }, () => c.get("/api/tokens", 3000, 120_000, fetcher, now)));
  assert.equal(reads, 1);
  assert.ok(all.every((x) => x.body === "v1"));
  now.add(2000);
  assert.equal((await c.get("/api/tokens", 3000, 120_000, fetcher, now)).body, "v1");
  now.add(1500);
  assert.equal((await c.get("/api/tokens", 3000, 120_000, fetcher, now)).body, "v2");
  assert.equal(reads, 2);
});

test("upstream cache: the indexer down or answering 5xx -> the last good answer, marked stale, for up to staleMs", async () => {
  const c = new UpstreamCache(), now = clock();
  await c.get("k", 1000, 60_000, ok("good"), now);
  now.add(5000);
  const a = await c.get("k", 1000, 60_000, async () => { throw new Error("timeout"); }, now);
  assert.deepEqual([a.body, a.stale], ["good", true]);
  const b = await c.get("k", 1000, 60_000, async () => ({ status: 502, body: "{}" }), now);
  assert.deepEqual([b.body, b.stale], ["good", true]);
  now.add(60_000);
  await assert.rejects(c.get("k", 1000, 60_000, async () => { throw new Error("timeout"); }, now));
});

test("upstream cache: errors are never stored (a 404 or 502 is not served to the next viewer as fresh)", async () => {
  const c = new UpstreamCache(), now = clock();
  let reads = 0;
  const f = async () => { reads++; return { status: 404, body: "nf" }; };
  await c.get("x", 5000, 60_000, f, now);
  await c.get("x", 5000, 60_000, f, now);
  assert.equal(reads, 2);
});

test("upstream cache: bounded; ttl 0 (history) is never stored", async () => {
  const c = new UpstreamCache(3), now = clock();
  for (const k of ["a", "b", "c", "d"]) await c.get(k, 5000, 0, ok(k), now);
  let reads = 0;
  await c.get("a", 5000, 0, async () => { reads++; return { status: 200, body: "a2" }; }, now);
  assert.equal(reads, 1, "the oldest was evicted");
  let h = 0;
  await c.get("h", 0, 0, async () => { h++; return { status: 200, body: "" }; }, now);
  await c.get("h", 0, 0, async () => { h++; return { status: 200, body: "" }; }, now);
  assert.equal(h, 2);
});

test("upstream cache: wired into the market proxy for every JSON path, logos excluded", () => {
  const src = readFileSync(new URL("../app/api/elysium/market/[...path]/route.ts", import.meta.url), "utf8");
  assert.match(src, /if \(!sub\.startsWith\("img\/"\)\) \{\s*const c = await SHARED\.get\(target, maxAge \* 1000, STALE_MS/);
  assert.match(src, /filterListForHost\(JSON\.parse\(body\)/);
});

test("market proxy route (as deployed): an indexer that stalls after a good answer -> the good answer, 200, marked stale", async () => {
  const realFetch = globalThis.fetch;
  let mode = "ok", upstreamCalls = 0;
  globalThis.fetch = async (url) => {
    upstreamCalls++;
    if (mode === "stall") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    return new Response(JSON.stringify({ ready: true, total: 1, counts: { all: 1 }, tokens: [{ address: "0x" + "ab".repeat(20), symbol: "OK" }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { GET } = await import("../app/api/elysium/market/[...path]/route.ts");
    const call = (q) => GET(new Request(`https://unipad.club/launchpad/api/elysium/market/tokens?${q}`, { headers: { host: "unipad.club" } }), { params: Promise.resolve({ path: ["tokens"] }) });
    const q = `sort=trending&probe=${Math.random()}`;
    const a = await call(q);
    assert.equal(a.status, 200);
    assert.equal(a.headers.get("x-elysium-stale"), null);
    const n0 = upstreamCalls;
    await Promise.all([call(q), call(q), call(q)]); // within the 3 s TTL: no upstream read at all
    assert.equal(upstreamCalls, n0);
    mode = "stall";
    await new Promise((r) => setTimeout(r, 3100)); // past the TTL
    const b = await call(q);
    assert.equal(b.status, 200, "served, not 502");
    assert.ok(Number(b.headers.get("x-elysium-stale")) >= 3, "marked stale with its age");
    assert.equal(b.headers.get("cache-control"), "no-store", "a stale answer is never cached by the browser");
    assert.equal((await b.json()).tokens[0].symbol, "OK");
    const c = await call(`sort=new&probe=${Math.random()}`); // never answered before: nothing to fall back on
    assert.equal(c.status, 502);
  } finally { globalThis.fetch = realFetch; }
});

test("upstream cache swr (the token page's server seed): a good answer up to staleMs old comes back at once, marked stale with its real age, and ONE refresh runs behind it", async () => {
  const c = new UpstreamCache(), now = clock();
  await c.get("t", 3000, 120_000, ok("v1"), now);
  const firstAt = now();
  now.add(30_000);
  let reads = 0, release;
  const slow = () => { reads++; return new Promise((r) => { release = () => r({ status: 200, body: "v2" }); }); };
  const a = await c.get("t", 3000, 120_000, slow, now, { swr: true });
  assert.deepEqual([a.body, a.stale, a.at], ["v1", true, firstAt], "no wait on the slow upstream");
  const b = await c.get("t", 3000, 120_000, slow, now, { swr: true });
  assert.equal(b.body, "v1");
  assert.equal(reads, 1, "one refresh, not one per seed");
  release();
  await new Promise((r) => setTimeout(r, 0));
  const fresh = await c.get("t", 3000, 120_000, slow, now);
  assert.deepEqual([fresh.body, fresh.stale], ["v2", undefined], "the refresh landed");
  // a poll (no swr) past the TTL still waits for a live read: an old price is never served as live
  now.add(5000);
  const p = c.get("t", 3000, 120_000, slow, now);
  release();
  assert.equal((await p).body, "v2");
  // older than staleMs: swr waits like everyone else
  now.add(200_000);
  const late = c.get("t", 3000, 120_000, async () => ({ status: 200, body: "v3" }), now, { swr: true });
  assert.equal((await late).body, "v3");
});
