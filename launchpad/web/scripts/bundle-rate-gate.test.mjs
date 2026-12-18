// The bundle's per-user RPC budget (lib/bundle/rateGate.ts) on a fake clock, plus a small in-process run of the load
// scenario (scripts/bundle-load.mjs does the full one): with the gate, a 300-wallet read burst never trips the proxy's
// 600/IP/min sliding window; without it, it does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const G = await import("../lib/bundle/rateGate.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/** A fake clock whose sleep advances time (and lets other waiters run). */
function clock() {
  let t = 1_000_000;
  const timers = [];
  const sleep = (ms) => new Promise((r) => { timers.push({ at: t + ms, r }); });
  const tick = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    if (!timers.length) return false;
    timers.sort((a, b) => a.at - b.at);
    const n = timers.shift();
    t = Math.max(t, n.at);
    n.r();
    return true;
  };
  return { now: () => t, sleep, tick, set: (x) => { t = x; } };
}
async function drain(c, p) {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 100_000 && !done; i++) if (!(await c.tick())) await new Promise((r) => setImmediate(r));
  return p;
}

/** The proxy's limiter (lib/server/comments.ts rateLimit, 600 per sliding 60 s), applied per item. */
function proxyLimiter(now, max = 600, windowMs = 60_000) {
  let hits = [];
  return (items) => {
    const t = now();
    hits = hits.filter((x) => t - x < windowMs);
    if (hits.length + items > max) { for (let i = hits.length; i < max; i++) hits.push(t); return false; } // the route charges items until refusing
    for (let i = 0; i < items; i++) hits.push(t);
    return true;
  };
}

test("never more than perWindow items in any window, FIFO, and the wait is reported", async () => {
  const c = clock();
  const g = G.createRateGate({ perWindow: 480, now: c.now, sleep: c.sleep });
  const log = [];
  const jobs = Array.from({ length: 12 }, (_, i) => g.run(100, async () => { log.push({ i, at: c.now() }); }));
  await drain(c, Promise.all(jobs));
  assert.deepEqual(log.map((x) => x.i), [...Array(12).keys()], "first come, first served");
  for (const a of log) {
    const inWin = log.filter((b) => b.at > a.at - 60_000 && b.at <= a.at).length * 100;
    assert.ok(inWin <= 480, `window ending at ${a.at} carried ${inWin}`);
  }
  assert.equal(log.filter((x) => x.at === log[0].at).length, 4, "the first 400 go at once (a burst is fine)");
  assert.ok(g.stats().waits > 0 && g.stats().spent === 1200);
});

test("cost is clamped to the batch cap; a debit from another tab spends the same budget", async () => {
  const c = clock();
  const g = G.createRateGate({ perWindow: 480, maxCost: 100, now: c.now, sleep: c.sleep });
  g.debit(450);
  assert.equal(g.available(), 30);
  let ran = 0;
  const p = g.run(5_000, async () => { ran++; });
  await drain(c, p);
  assert.equal(ran, 1);
  assert.ok(c.now() >= 1_000_000 + 60_000, "waited for the other tab's spend to leave the window");
  assert.equal(g.stats().spent, 100);
});

test("penalize: jittered exponential backoff, a burst of refusals escalates once, ok() resets", () => {
  const c = clock();
  const g = G.createRateGate({ perWindow: 600, now: c.now, sleep: c.sleep, random: () => 0.5, baseBackoffMs: 500, maxBackoffMs: 4_000 });
  const t0 = c.now();
  assert.equal(g.penalize(), t0 + 500);
  for (let i = 0; i < 20; i++) assert.equal(g.penalize(), t0 + 500, "in-flight refusals join the same pause");
  assert.equal(g.available(), 0);
  c.set(t0 + 600); assert.equal(g.penalize(), t0 + 600 + 1000);
  c.set(t0 + 2_000); assert.equal(g.penalize(), t0 + 2_000 + 2000);
  c.set(t0 + 10_000); assert.equal(g.penalize(), t0 + 10_000 + 4000, "capped");
  g.ok(); c.set(t0 + 20_000); assert.equal(g.penalize(), t0 + 20_000 + 500);
  g.pauseUntil(t0 + 99_000); assert.equal(g.available(), 0);
});

test("concurrency slots bound in-flight requests", async () => {
  const c = clock();
  const g = G.createRateGate({ perWindow: 10_000, concurrency: 3, now: c.now, sleep: c.sleep });
  let live = 0, peak = 0;
  const jobs = Array.from({ length: 20 }, () => g.run(1, async () => { live++; peak = Math.max(peak, live); await c.sleep(10); live--; }));
  await drain(c, Promise.all(jobs));
  assert.equal(peak, 3);
});

test("maxWaitMs: a request the budget can't take soon is refused unsent (spends nothing); FIFO moves on", async () => {
  const c = clock();
  const g = G.createRateGate({ perWindow: 480, now: c.now, sleep: c.sleep });
  await drain(c, g.run(100, async () => {}));
  g.debit(380);
  await assert.rejects(g.run(50, async () => assert.fail("must not run"), { maxWaitMs: 1_500 }), (e) => e instanceof G.GateOverflow && e.waitMs > 1_500);
  assert.equal(g.stats().overflows, 1); assert.equal(g.stats().spent, 100);
  let ran = false; await drain(c, g.run(1, async () => { ran = true; }, { maxWaitMs: 70_000 }));
  assert.ok(ran, "a request willing to wait still gets through after the refused one");
  const f = G.gatedFetch(g, async () => assert.fail("never sent"), 3, undefined, undefined, 10);
  g.debit(480);
  const r = await f("http://x", { body: "[{}]" });
  assert.equal(r.status, G.OVERFLOW_STATUS); assert.equal(r.headers.get("x-bundle-gate"), "overflow");
  assert.notEqual(G.OVERFLOW_STATUS, 429, "viem retries a 429 on the same endpoint; the overflow must fail over at once");
});

test("margin: a spend is held past the window, so the server (which stamps on arrival) never sees an overshoot", async () => {
  const c = clock();
  const g = G.createRateGate({ perWindow: 10, marginMs: 1_000, now: c.now, sleep: c.sleep });
  const t0 = c.now();
  await drain(c, g.run(10, async () => {}));
  let at = 0; await drain(c, g.run(1, async () => { at = c.now(); }));
  assert.ok(at >= t0 + 61_000, `released at +${at - t0} ms`);
});

test("rpcCost counts batch items the way the proxy does", () => {
  assert.equal(G.rpcCost(JSON.stringify([{}, {}, {}])), 3);
  assert.equal(G.rpcCost(JSON.stringify({ id: 1 })), 1);
  assert.equal(G.rpcCost("not json"), 1);
  assert.equal(G.rpcCost(undefined), 1);
});

test("gatedFetch: a 429 backs off and resends; success resets; the last 429 is handed back", async () => {
  const c = clock();
  const g = G.createRateGate({ perWindow: 600, now: c.now, sleep: c.sleep, random: () => 0.5 });
  let n = 0;
  const f = G.gatedFetch(g, async () => (++n < 3 ? new Response("busy", { status: 429 }) : Response.json({ ok: 1 })), 3);
  const r = await drain(c, f("http://x", { method: "POST", body: "[{},{}]" }));
  assert.equal(r.status, 200); assert.equal(n, 3); assert.equal(g.stats().penalties, 2); assert.equal(g.stats().spent, 6);
  const always = G.gatedFetch(g, async () => new Response("busy", { status: 429, headers: { "retry-after": "2" } }), 1);
  const t = c.now();
  const r2 = await drain(c, always("http://x", { body: "{}" }));
  assert.equal(r2.status, 429);
  assert.ok(c.now() - t >= 2_000, "Retry-After honoured");
});

test("load (fake clock): 300-wallet bundle bursts - gated: 0 refusals; ungated: refusals", async () => {
  // per user: Recover (300 + 100 legacy balances, multicall'd to ~40 eth_calls + 300 approvals folded to ~20) + a
  // separate-tx trade (300 nonces + 300 balances + receipts ~ 120 polls) = ~1080 items, in batches of <= 100
  const items = 40 + 20 + 300 + 300 + 120;
  const batches = []; for (let k = items; k > 0; k -= 100) batches.push(Math.min(100, k));
  for (const gated of [true, false]) {
    const c = clock();
    const allow = proxyLimiter(c.now);
    const g = G.createRateGate({ perWindow: 480, now: c.now, sleep: c.sleep });
    let refused = 0, sent = 0;
    const send = async (b) => { sent += b; if (!allow(b)) refused++; };
    const t0 = c.now();
    await drain(c, Promise.all(batches.map((b) => (gated ? g.run(b, () => send(b)) : send(b)))));
    if (gated) {
      assert.equal(refused, 0, "never refused");
      assert.ok(c.now() - t0 <= 2 * 60_000 + 1, `done inside the budget's minutes (${c.now() - t0} ms)`);
    } else assert.ok(refused > 0, "ungated bursts are refused");
    assert.equal(sent, items);
  }
});

test("the Arc engine sends proxy reads and broadcasts through the shared gates", () => {
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /batch: \{ batchSize: 100, wait: 8 \}, fetchFn: proxyFetch\(\)/);
  assert.match(eng, /sendGate\(\)\.run\(1, \(\) => Promise\.any\(ARC_RPCS\.map\(one\)\)\)/);
  assert.match(eng, /sendGate\(\)\.penalize\(\);/);
  const gate = src("lib/client/bundle/rpcGate.ts");
  assert.match(gate, /PROXY_BUDGET_PER_MIN = 480/);
  assert.match(gate, /PROXY_BATCH_MAX = 100/);
  assert.match(gate, /new BroadcastChannel\("unipad-bundle-rpc-gate"\)/);
  assert.match(gate, /PROXY_MAX_WAIT_MS = 1_500/);
  // the proxy's numbers the gate mirrors
  const route = src("app/api/arc/rpc/route.ts");
  assert.match(route, /rateLimit\(`arc-rpc:\$\{callerIp\(req\)\}`, 600\)/);
  assert.match(route, /body\.length > 100/);
});

test("Arc proxy body cap (2026-11-08 live 413): a 100-request batch of 4 KB multicalls is split under the cap and merged in order", async () => {
  const cap = Number(/readJsonCapped\(req, ([\d_]+)\)/.exec(src("app/api/arc/rpc/route.ts"))[1].replaceAll("_", ""));
  const rg = src("lib/client/bundle/rpcGate.ts");
  const max = Number(/PROXY_BODY_MAX = ([\d_]+)/.exec(rg)[1].replaceAll("_", ""));
  assert.ok(max < cap, "pieces stay under the proxy's cap");
  assert.match(rg, /return splitBatchFetch\(gatedFetch\(/);
  // the live one: 43 eth_calls of a 4,096-byte Multicall3 calldata = 356 KB in one body
  const data = "0x82ad56cb" + "ab".repeat(4096);
  const reqs = Array.from({ length: 43 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "eth_call", params: [{ to: "0xcA11bde05977b3631167028862bE2a173976CA11", data }, "latest"] }));
  const body = JSON.stringify(reqs);
  assert.ok(body.length > cap, `the unsplit body is over the cap (${body.length})`);
  const seen = [];
  const inner = async (_u, init) => {
    seen.push(init.body.length);
    if (init.body.length > cap) return new Response("{}", { status: 413 });
    const b = JSON.parse(init.body), one = (r) => ({ jsonrpc: "2.0", id: r.id, result: `0x${r.id}` });
    return new Response(JSON.stringify(Array.isArray(b) ? b.map(one) : one(b)), { status: 200 });
  };
  const f = G.splitBatchFetch(inner, max);
  const res = await f("https://unipad.club/launchpad/api/arc/rpc", { method: "POST", body });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.map((x) => x.id), reqs.map((r) => r.id), "every answer, in order");
  assert.ok(seen.length >= 2 && seen.every((n) => n <= max), `pieces ${seen}`);
  // small or non-batch bodies go through untouched, once
  seen.length = 0;
  await f("u", { method: "POST", body: JSON.stringify(reqs.slice(0, 3)) });
  await f("u", { method: "POST", body: JSON.stringify(reqs[0]) });
  assert.equal(seen.length, 2);
  // a part that fails is handed back as is (the caller sees the real status)
  const failing = G.splitBatchFetch(async (_u, init) => (JSON.parse(init.body)[0].id === 0 ? new Response("{}", { status: 429 }) : inner(_u, init)), max);
  assert.equal((await failing("u", { method: "POST", body })).status, 429);
});
