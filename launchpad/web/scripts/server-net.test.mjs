// lib/server/net.ts: the outbound Agent behind every server fetch (instrumentation.ts installs it).
//
// Why it exists, measured on the production Fly machine 2026-10-16: the shared IPv4 NAT egress
// drew HTTP 429 from rpc.mainnet.arc.io on ~half of eth_call/eth_getBalance requests while the
// machine's own IPv6 drew none, so /api/wallet failed every leg after viem's retry ladder; getaddrinfo
// was uncached on a 4-thread pool under a 30-chain fan-out; and nothing capped sockets per host.
//
// Offline: the only sockets are a loopback HTTP server this file starts.
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const N = await import("../lib/server/net.ts");

const A4 = { address: "104.18.20.97", family: 4 };
const A4b = { address: "104.18.21.97", family: 4 };
const A6 = { address: "2606:4700::6812:1461", family: 6 };
const lookupP = (lk, host, opts) => new Promise((res, rej) => lk.lookup(host, opts, (e, a, f) => (e ? rej(e) : res(f === undefined ? a : [a, f]))));

test("IPv6 first when asked (the Fly egress fix), the resolver's order otherwise", async () => {
  const resolve = async () => [A4, A6, A4b];
  const v6 = N.createCachedLookup({ resolve, preferIpv6: true });
  assert.deepEqual(await lookupP(v6, "rpc.example", { all: true }), [A6, A4, A4b], "all: AAAA ahead, A order kept");
  assert.deepEqual(await lookupP(v6, "rpc.example", {}), [A6.address, 6], "single answer: the IPv6 one");
  assert.deepEqual(await lookupP(v6, "rpc.example", { family: 4 }), [A4.address, 4], "an explicit family is honoured");
  assert.deepEqual(await lookupP(v6, "rpc.example", 4), [A4.address, 4], "numeric family form");
  const plain = N.createCachedLookup({ resolve });
  assert.deepEqual(await lookupP(plain, "rpc.example", { all: true }), [A4, A6, A4b]);
});

test("KyberSwap goes over IPv4 even with IPv6 preferred: it throttles Fly's IPv6 egress (audit R5UI-1)", async () => {
  const resolve = async () => [A6, A4, A4b];
  const v6 = N.createCachedLookup({ resolve, preferIpv6: true });
  assert.deepEqual(await lookupP(v6, "aggregator-api.kyberswap.com", { all: true }), [A4, A4b]);
  assert.deepEqual(await lookupP(v6, "aggregator-api.kyberswap.com", {}), [A4.address, 4]);
  assert.deepEqual(await lookupP(v6, "rpc.example", { all: true }), [A6, A4, A4b], "every other host: IPv6 first as before");
  const v6only = N.createCachedLookup({ resolve: async () => [A6], preferIpv6: true });
  assert.deepEqual(await lookupP(v6only, "aggregator-api.kyberswap.com", {}), [A6.address, 6], "no A record: IPv6 still works");
});

test("one getaddrinfo per host per TTL, shared by a fan-out", async () => {
  let calls = 0;
  let t = 0;
  const lk = N.createCachedLookup({ resolve: async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return [A4]; }, now: () => t, freshMs: 60_000, staleMs: 600_000 });
  await Promise.all(Array.from({ length: 50 }, () => lookupP(lk, "a.example", { all: true })));
  assert.equal(calls, 1, "50 concurrent lookups, one resolve (single-flight)");
  t = 59_000;
  await lookupP(lk, "a.example", {});
  assert.equal(calls, 1, "fresh hit");
  await lookupP(lk, "b.example", {});
  assert.equal(calls, 2, "per host");
});

test("a stale answer is served at once and refreshed behind; a failed refresh keeps it until staleMs", async () => {
  let t = 0;
  let fail = false;
  let calls = 0;
  const lk = N.createCachedLookup({ resolve: async () => { calls++; if (fail) throw Object.assign(new Error("EAI_AGAIN"), { code: "EAI_AGAIN" }); return [A4]; }, now: () => t, freshMs: 1000, staleMs: 10_000 });
  await lookupP(lk, "h.example", {});
  t = 5000;
  fail = true;
  assert.deepEqual(await lookupP(lk, "h.example", {}), [A4.address, 4], "stale served despite the resolver failing");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2, "it did try to refresh");
  t = 20_000;
  await assert.rejects(lookupP(lk, "h.example", {}), /EAI_AGAIN/, "past staleMs a failing resolver is reported, not papered over");
});

test("no address of the asked family is ENOTFOUND, not a crash", async () => {
  const lk = N.createCachedLookup({ resolve: async () => [A4] });
  await assert.rejects(lookupP(lk, "v4only.example", { family: 6 }), (e) => e.code === "ENOTFOUND");
  const empty = N.createCachedLookup({ resolve: async () => [] });
  await assert.rejects(lookupP(empty, "none.example", { all: true }), (e) => e.code === "ENOTFOUND");
});

test("config: IPv6-first by default only on Fly, off entirely on Vercel, sane per-host cap", () => {
  assert.deepEqual(N.serverNetConfig({}), { enabled: true, preferIpv6: false, perHost: 24 });
  assert.equal(N.serverNetConfig({ FLY_MACHINE_ID: "86e274aee91108" }).preferIpv6, true);
  assert.equal(N.serverNetConfig({ FLY_MACHINE_ID: "x", SERVER_NET_PREFER_IPV6: "0" }).preferIpv6, false);
  assert.equal(N.serverNetConfig({ SERVER_NET_PREFER_IPV6: "1" }).preferIpv6, true);
  assert.equal(N.serverNetConfig({ VERCEL: "1" }).enabled, false, "a custom Agent silently breaks fetch on Vercel");
  assert.equal(N.serverNetConfig({ VERCEL: "1", SERVER_NET: "on" }).enabled, true);
  assert.equal(N.serverNetConfig({ SERVER_NET: "off" }).enabled, false);
  assert.equal(N.serverNetConfig({ SERVER_FETCH_PER_HOST: "8" }).perHost, 8);
  assert.equal(N.serverNetConfig({ SERVER_FETCH_PER_HOST: "0" }).perHost, 24);
  assert.equal(N.serverNetConfig({ SERVER_FETCH_PER_HOST: "nope" }).perHost, 24);
});

test("installed: the platform fetch goes through it - cached DNS, per-host cap, keep-alive", async (t) => {
  let inFlight = 0;
  let peak = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    sockets.add(req.socket);
    inFlight++;
    peak = Math.max(peak, inFlight);
    setTimeout(() => { inFlight--; res.end("ok"); }, 30);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  const port = server.address().port;
  let resolves = 0;
  const cfg = N.installServerNet({ SERVER_FETCH_PER_HOST: "3" }, { resolve: async (h) => { resolves++; assert.equal(h, "pool.test"); return [{ address: "127.0.0.1", family: 4 }]; } });
  assert.equal(cfg.perHost, 3);
  assert.equal(N.installServerNet({ SERVER_FETCH_PER_HOST: "99" }).perHost, 3, "idempotent: the first install wins");
  // globalThis.fetch is Node's bundled undici; it must honour the npm undici's global dispatcher.
  const bodies = await Promise.all(Array.from({ length: 12 }, () => fetch(`http://pool.test:${port}/`).then((r) => r.text())));
  assert.deepEqual(new Set(bodies), new Set(["ok"]));
  assert.equal(peak, 3, `12 concurrent requests to one host, at most 3 at once (peak ${peak})`);
  assert.equal(resolves, 1, "one DNS resolve for the whole fan-out");
  assert.ok(sockets.size <= 3, `sockets were kept alive and reused (${sockets.size} opened)`);
});
