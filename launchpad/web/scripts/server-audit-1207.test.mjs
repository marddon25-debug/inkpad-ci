// Server security audit 2026-12-07 (scratchpad audit-server-security.md): one test per fix, offline.
//  HIGH-1 capped request bodies · HIGH-2 swr bytes/age bound + route-cache keys · HIGH-3 callerIp behind Cloudflare
//  MED-1 /api/starknet/rpc policy + its own lane · MED-2 permanent referral tx marks · LOW-1 CCTP domain normalized
//  LOW-2 relay errors redacted.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "audit-1207-"));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", KV_URL: "", REDIS_URL: "", STARKNET_RPC_URL: "" });
delete process.env.VERCEL;
process.chdir(TMP);

const A = await import("../lib/server/apiError.ts");

// --- HIGH-1 -------------------------------------------------------------------------------------
test("HIGH-1: a chunked body past the cap is refused (413) without being buffered whole", async () => {
  let pulled = 0;
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  const body = new ReadableStream({ pull(c) { pulled++; c.enqueue(chunk); if (pulled > 1_000) c.close(); } });
  const req = new Request("http://x/", { method: "POST", body, duplex: "half" });
  await assert.rejects(A.readJsonCapped(req, 100_000), (e) => e.status === 413);
  assert.ok(pulled < 5, `stopped after ${pulled} chunks`);
  await assert.rejects(A.readTextCapped(new Request("http://x/", { method: "POST", body: "x".repeat(10), headers: { "content-length": "999999" } }), 1_000), (e) => e.status === 413);
  assert.equal(await A.readTextCapped(new Request("http://x/", { method: "POST", body: "{\"a\":1}" }), 1_000), "{\"a\":1}");
  assert.deepEqual(await A.readJsonCapped(new Request("http://x/", { method: "POST", body: "{\"a\":1}" }), 1_000), { a: 1 });
});

test("HIGH-1: no route handler reads a request body uncapped", () => {
  const files = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : f.name === "route.ts" && files.push(path.join(d, f.name)); };
  walk(path.join(ROOT, "app/api"));
  const bad = files.filter((f) => !f.includes("copytrade/devrpc")) // dev-only: 404 in production before it reads
    .filter((f) => /\breq\.(json|text|arrayBuffer|formData)\(\)/.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(ROOT, f));
  assert.deepEqual(bad, []);
});

// --- HIGH-3 -------------------------------------------------------------------------------------
test("HIGH-3: callerIp trusts Cloudflare, never a caller-typed X-Real-IP in production", () => {
  const save = { NODE_ENV: process.env.NODE_ENV, FLY_APP_NAME: process.env.FLY_APP_NAME, TRUSTED_PROXY_HEADERS: process.env.TRUSTED_PROXY_HEADERS };
  const ip = (h) => A.callerIp(new Request("http://x/", { headers: h }));
  try {
    process.env.NODE_ENV = "production"; delete process.env.FLY_APP_NAME; delete process.env.TRUSTED_PROXY_HEADERS;
    // the self-host behind the tunnel
    assert.equal(ip({ "cf-connecting-ip": "198.51.100.7", "x-real-ip": "1.2.3.4" }), "198.51.100.7");
    assert.equal(ip({ "x-real-ip": "1.2.3.4" }), "local", "a rotated X-Real-IP is no fresh bucket");
    assert.equal(ip({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" }), "local");
    assert.equal(ip({ "cf-connecting-ip": "2001:db8:1:2::9" }), ip({ "cf-connecting-ip": "2001:db8:1:2::1" }), "IPv6 still by /64");
    process.env.TRUSTED_PROXY_HEADERS = "1";
    assert.equal(ip({ "x-real-ip": "1.2.3.4" }), "1.2.3.4", "opt-in for a proxy that sets it");
    delete process.env.TRUSTED_PROXY_HEADERS;
    // Fly: CF-Connecting-IP only when the hop Fly saw is a Cloudflare edge
    process.env.FLY_APP_NAME = "starkpad-fun";
    assert.equal(ip({ "fly-client-ip": "172.70.1.2", "cf-connecting-ip": "198.51.100.7" }), "198.51.100.7");
    assert.equal(ip({ "fly-client-ip": "203.0.113.5", "cf-connecting-ip": "198.51.100.7" }), "203.0.113.5", "direct to *.fly.dev: the header is the caller's");
    assert.equal(ip({ "fly-client-ip": "203.0.113.5", "x-real-ip": "1.1.1.1" }), "203.0.113.5");
    assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }), "203.0.113.7", "Fly appends: the rightmost hop");
  } finally {
    for (const [k, v] of Object.entries(save)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("HIGH-3: Cloudflare edge ranges", () => {
  for (const x of ["172.70.1.2", "104.16.0.1", "162.159.255.255", "2606:4700::1", "2a06:98c7:ffff::1", "::ffff:173.245.48.9"]) assert.ok(A.isCloudflareIp(x), x);
  for (const x of ["203.0.113.5", "8.8.8.8", "172.80.0.1", "2001:db8::1", "2a06:98d0::1", "nonsense", ""]) assert.ok(!A.isCloudflareIp(x), x);
});

// --- HIGH-2 -------------------------------------------------------------------------------------
test("HIGH-2: swr drops by bytes (LRU) and by age, and junk params share one route-cache key", async () => {
  const S = await import("../lib/server/swr.ts");
  const RC = await import("../lib/server/routeCache.ts");
  const big = "x".repeat(8 * 1024 * 1024);
  const n = Math.ceil(S.SWR_MAX_BYTES / big.length) + 10;
  for (let i = 0; i < n; i++) await S.swr(`audit:big:${i}`, 60_000, 60_000, async () => ({ body: big + i }));
  const st = S.swrStats();
  assert.ok(st.bytes <= S.SWR_MAX_BYTES, `held ${st.bytes}`);
  assert.ok(st.entries < n);
  // the newest stays, the oldest went
  let loads = 0;
  await S.swr(`audit:big:${n - 1}`, 60_000, 60_000, async () => (loads++, { body: "" }));
  await S.swr("audit:big:0", 60_000, 60_000, async () => (loads++, { body: "" }));
  assert.equal(loads, 1);
  // age: past staleMs it is reloaded (and not kept)
  let v = 0;
  await S.swr("audit:age", 1, 5, async () => ++v);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(await S.swr("audit:age", 1, 5, async () => ++v), 2);

  assert.equal(RC.routeCacheKey("http://x/api/starknet/launches?live=1&z=1", ["live"]), RC.routeCacheKey("http://x/api/starknet/launches?z=99&live=1", ["live"]));
  assert.notEqual(RC.routeCacheKey("http://x/a?live=1&token=0x1", ["live", "token"]), RC.routeCacheKey("http://x/a?live=1&token=0x2", ["live", "token"]));
  assert.match(read("app/api/starknet/launches/route.ts"), /cachedGET\(req, 15000, 300000, \(r\) => getUncached\(r\), LAUNCHES_PARAMS\)/);
});

// --- MED-1 --------------------------------------------------------------------------------------
test("MED-1: the Starknet RPC door: allowlist, per-class limits, body cap, its own small lane", async () => {
  const P = await import("../lib/server/starknet/rpcProxy.ts");
  assert.equal(P.classifyRpcMethod("starknet_call"), "read");
  assert.equal(P.classifyRpcMethod("starknet_getBlockWithTxs"), "heavy");
  assert.equal(P.classifyRpcMethod("starknet_addInvokeTransaction"), "broadcast");
  for (const m of ["starknet_getEvents", "starknet_traceBlockTransactions", "starknet_addDeclareTransaction", "eth_call", ""]) assert.equal(P.classifyRpcMethod(m), null, m);
  assert.ok(P.RPC_PROXY_LANE < 20, "fewer than snRpc's 20 shared slots");
  assert.ok(P.RPC_PROXY_MAX_BODY <= 400_000);

  const lane = P.createLane(2, 1, 50);
  let peak = 0, live = 0, release;
  const gate = new Promise((r) => (release = r));
  const job = () => lane.run(async () => { live++; peak = Math.max(peak, live); await gate; live--; return 1; });
  const a = job(), b = job(), c = job(); // 2 running, 1 queued
  const full = await lane.run(async () => 1); // queue full
  assert.deepEqual(full, { ok: false });
  assert.equal(peak, 2);
  release();
  assert.deepEqual(await Promise.all([a, b, c]), [{ ok: true, v: 1 }, { ok: true, v: 1 }, { ok: true, v: 1 }]);
  // a waiter that waits too long gives up
  let hold; const held = new Promise((r) => (hold = r));
  const l2 = P.createLane(1, 5, 20);
  const x = l2.run(() => held);
  assert.deepEqual(await l2.run(async () => 1), { ok: false });
  hold(); await x;

  const route = read("app/api/starknet/rpc/route.ts");
  assert.match(route, /runRpcProxyCall\(ip, kind, /);
  assert.match(route, /readJsonCapped\(req, RPC_PROXY_MAX_BODY\)/);
  assert.match(route, /sn:rpc:heavy:/);
});

test("RPC door: one IP can't fill the shared lane; another IP's broadcast still goes through", async () => {
  const P = await import("../lib/server/starknet/rpcProxy.ts");
  const shared = P.createLane(8, 300, 200), broadcast = P.createLane(4, 300, 200);
  const ip = { read: P.createKeyedLanes(3, 60, 200), heavy: P.createKeyedLanes(2, 60, 200), broadcast: P.createKeyedLanes(2, 60, 200) };
  const lanes = { ip, shared, broadcast };
  let release; const gate = new Promise((r) => (release = r));
  // a flood of slow reads + heavy reads + broadcasts from ONE caller
  const flood = [
    ...Array.from({ length: 20 }, () => P.runRpcProxyCall("1.1.1.1", "read", () => gate, lanes)),
    ...Array.from({ length: 10 }, () => P.runRpcProxyCall("1.1.1.1", "heavy", () => gate, lanes)),
    ...Array.from({ length: 10 }, () => P.runRpcProxyCall("1.1.1.1", "broadcast", () => gate, lanes)),
  ];
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(shared.stats().active, 5, "3 reads + 2 heavy of the 8 places, the rest wait in the caller's own queue");
  assert.equal(broadcast.stats().active, 2, "2 of its broadcasts at once");
  assert.equal(ip.read.stats("1.1.1.1").waiting, 17);
  // another user: a read and a broadcast both get a place at once
  assert.deepEqual(await P.runRpcProxyCall("2.2.2.2", "broadcast", async () => "sent", lanes), { ok: true, v: "sent" });
  assert.deepEqual(await P.runRpcProxyCall("2.2.2.2", "read", async () => "read", lanes), { ok: true, v: "read" });
  release();
  const done = await Promise.all(flood);
  assert.ok(done.every((x) => x.ok === true || x.ok === false));
  assert.equal(ip.read.size() + ip.heavy.size() + ip.broadcast.size(), 0, "idle per-IP lanes are dropped");
});

// --- MED-2 --------------------------------------------------------------------------------------
test("MED-2: a credited trade stays credited once, even after it leaves the 20k `seen` window", async () => {
  const C = await import("../lib/starknet/constants.ts");
  const { V2 } = await import("../lib/starknet/v2.ts");
  const { hash } = (await import("node:module")).createRequire(import.meta.url)("starknet");
  const KV = await import("../lib/server/kv.ts");
  const R = await import("../lib/server/starknet/referrals.ts");
  const pad = (x) => "0x" + BigInt(x).toString(16).padStart(64, "0");
  const trader = pad("0x1234abcd"), ref = pad("0x5678ef01"), tx = pad("0xdeadbeef01"), plat = pad(V2.platformRecipient);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_u, init) => {
    const j = JSON.parse(init.body);
    const ok = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }), { headers: { "content-type": "application/json" } });
    if (j.method === "starknet_getTransactionByHash") return ok({ sender_address: trader });
    if (j.method === "starknet_getTransactionReceipt") return ok({ execution_status: "SUCCEEDED", events: [{ from_address: C.STRK.address, keys: [hash.getSelectorFromName("Transfer"), trader, plat], data: ["0x3e8", "0x0"] }] });
    return new Response("{}", { status: 404 });
  };
  try {
    await KV.kvSave("starknet:referrals:v1", { payout: {}, bind: { [trader]: ref }, books: {}, seen: [] });
    const first = await R.recordTrade({ trader, txHash: tx });
    assert.equal(first.credited?.[pad(C.STRK.address)], "200");
    // the window rolls past it (20k newer credits)
    const s = (await KV.kvRead("starknet:referrals:v1", null)).v;
    await KV.kvSave("starknet:referrals:v1", { ...s, seen: [] });
    const again = await R.recordTrade({ trader, txHash: tx });
    assert.equal(again.reason, "already counted");
    const after = (await KV.kvRead("starknet:referrals:v1", null)).v;
    assert.equal(after.books[ref].owed[pad(C.STRK.address)], "200", "credited once");
    assert.equal(after.books[ref].trades, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.match(read("lib/server/starknet/referrals.ts"), /onceForTx\(paidMark\(tx\)/, "owner payouts too");
});

// --- LOW-1 --------------------------------------------------------------------------------------
test("LOW-1: one CCTP burn has one identity whatever the domain's spelling", async () => {
  const X = await import("../lib/server/starknet/cctp.ts");
  const tx = "0x" + "Ab".repeat(32);
  for (const d of ["6", "06", " 6", 6]) assert.deepEqual(X.cctpTransfer({ domain: d, tx }), { domain: 6, tx: tx.toLowerCase() });
  for (const d of ["6.0", "6e0", "-6", "", null, undefined, 6.5, "0x6"]) assert.throws(() => X.cctpTransfer({ domain: d, tx }), /bad transfer/, String(d));
  assert.throws(() => X.cctpTransfer({ domain: 6, tx: "0x12" }), /bad transfer/);
  const src = read("lib/server/starknet/cctp.ts");
  assert.match(src, /const t = cctpTransfer\(p\);\s*const id = `sn-cctp:\$\{t\.domain\}:\$\{t\.tx\}`;/);
});

// --- LOW-2 --------------------------------------------------------------------------------------
test("LOW-2: relay errors are generic to callers and redacted in logs", async () => {
  const { redactUrls } = await import("../lib/server/redactUrls.ts");
  const out = redactUrls("HTTP request failed.\nStatus: 429\nURL: https://arc-mainnet.example.com/v2/sk_live_abcdefghijklmnopqrstuvwxyz0123456789 body");
  assert.ok(!/example\.com|sk_live/.test(out), out);
  assert.match(redactUrls("tx 0x" + "a".repeat(64)), /0xa{64}/, "hashes stay readable");
  const route = read("app/api/multichain/starknet/relay/route.ts");
  assert.doesNotMatch(route, /error: String\(\(e as Error\)\.message\)/);
  assert.match(route, /RELAY_REFUSALS\.includes\(msg\)/);
  assert.doesNotMatch(read("lib/server/multichain/starknetRelay.ts"), /error: all \? undefined : String\(/);
});
