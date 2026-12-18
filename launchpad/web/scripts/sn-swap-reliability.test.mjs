// STARKPad swap reliability (2026-12-08, scripts/sn-swap-probe.mjs measured every route on mainnet): the swap watchdog
// benches a route failing its probes and routing skips it (RPC node, AVNU, Ekubo pool index, StarkPad Router); the
// swap API retries a transient failure once and names a token still on its bonding curve instead of "no route"; the
// swap box retries a transient failure once before showing an error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "", STARKPAD_ROUTER: "0x123" } }).trim().split("\n").at(-1));
const M = (f) => JSON.stringify(WEB + f);
// The AVNU request gate (avnuGate.ts) and its calls in aggregator / swap / router / prices / outputValue ship apart
// from the watchdog. A tree without the gate must still build, boot and run the watchdog; the gate's own skip is
// pinned only where the gate is.
const GATE = existsSync(WEB + "lib/server/starknet/avnuGate.ts");

test("routeHealth: two failures in a row bench, slow counts as a failure, one pass unbenches, events logged", () => {
  const r = run(`
const H = await import(${M("lib/starknet/routeHealth.ts")});
H.resetRouteHealth();
const a = H.recordProbe("x", false, 100, "HTTP 500");
const b1 = H.routeBenched("x");
const b = H.recordProbe("x", false, 100, "HTTP 500");
const b2 = H.routeBenched("x");
const c = H.recordProbe("x", true, 100);
const slow1 = H.recordProbe("y", true, H.SLOW_MS + 1); const slow2 = H.recordProbe("y", true, H.SLOW_MS + 1);
console.log(JSON.stringify({ a, b1, b: b?.kind, b2, c: c?.kind, after: H.routeBenched("x"), slow: slow2?.kind, slowWhy: slow2?.why, unknown: H.routeBenched("never"), log: H.routeHealth().log.map((e) => e.kind) }));`);
  assert.equal(r.a, null, "one failure is not a bench");
  assert.equal(r.b1, false);
  assert.equal(r.b, "bench");
  assert.equal(r.b2, true);
  assert.equal(r.c, "unbench");
  assert.equal(r.after, false);
  assert.equal(r.slow, "bench", "a probe slower than SLOW_MS is a failure");
  assert.match(r.slowWhy, /slow/);
  assert.equal(r.unknown, false, "a route never probed is never benched");
  assert.deepEqual(r.log, ["bench", "unbench", "bench"]);
});

test("benched routes are skipped: AVNU answers a local 429 without sending, the router is not planned, the RPC node goes last, the Ekubo index is not asked", () => {
  const r = run(`
let sent = [];
globalThis.fetch = async (u) => { sent.push(String(u)); return new Response(JSON.stringify({ topPools: [] }), { status: 200 }); };
const H = await import(${M("lib/starknet/routeHealth.ts")});
const G = ${GATE} ? await import(${M("lib/server/starknet/avnuGate.ts")}) : null;
const A = await import(${M("lib/starknet/aggregator.ts")});
const R = await import(${M("lib/server/starknet/rpc.ts")});
const P = await import(${M("lib/server/starknet/ekuboPools.ts")});
const bench = (n) => { H.recordProbe(n, false, 1, "down"); H.recordProbe(n, false, 1, "down"); };
H.resetRouteHealth();
const avnuOk = G ? (await G.avnuFetch("https://starknet.api.avnu.fi/q")).status : null; const avnuSentBefore = sent.length;
const routerBefore = A.starkpadRouter();
const nodes0 = R.starknetNodes();
bench(H.ROUTE.avnu); bench(H.ROUTE.router); bench(H.ROUTE.rpc(nodes0[0])); bench(H.ROUTE.ekuboIndex);
sent = [];
const av = G ? await G.avnuFetch("https://starknet.api.avnu.fi/q") : null;
const avnu = G ? { status: av.status, local: av.headers.get("x-avnu-gate"), sent: sent.length, stats: G.avnuGateStats().watchdogBenched } : null;
const avnuBenched = H.routeBenched(H.ROUTE.avnu);
const router = A.starkpadRouter(), configured = A.starkpadRouterConfigured();
const nodes1 = R.starknetNodes();
sent = [];
const pools = await P.ekuboPairPools("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "0x1234");
const indexAsked = sent.length;
H.recordProbe(H.ROUTE.ekuboIndex, true, 5);
await P.ekuboPairPools("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "0x1234");
console.log(JSON.stringify({ avnuOk, avnuSentBefore, avnu, avnuBenched, routerBefore, router, configured, first: nodes0[0], benchedIn: nodes1.includes(nodes0[0]), n0: nodes0.length, n1: nodes1.length, pools: pools.length, indexAsked, indexAfter: sent.length }));`);
  assert.equal(r.avnuBenched, true, "the watchdog's AVNU verdict is recorded with or without the gate");
  if (GATE) {
    assert.equal(r.avnuOk, 200);
    assert.equal(r.avnuSentBefore, 1);
    assert.deepEqual(r.avnu, { status: 429, local: "benched", sent: 0, stats: true });
  } else {
    assert.equal(r.avnu, null);
    assert.equal(r.avnuSentBefore, 0, "no gate in this tree: nothing was sent on its behalf");
  }
  assert.equal(r.routerBefore, "0x123");
  assert.equal(r.router, null, "a benched router is not offered");
  assert.equal(r.configured, "0x123", "the watchdog still sees it, to unbench it");
  assert.equal(r.benchedIn, false, "a benched node is left out of the node list");
  assert.equal(r.n1, r.n0 - 1);
  assert.equal(r.indexAsked, 0, "a benched index is not asked");
  assert.ok(r.pools > 0, "the known pool shapes are still tried");
  assert.equal(r.indexAfter, 1, "asked again once unbenched");
});

test("watchdog round: a failing route is benched after two rounds (hook + log), a hung probe times out, skip sends nothing, a pass unbenches", () => {
  const r = run(`
const H = await import(${M("lib/starknet/routeHealth.ts")});
const W = await import(${M("lib/server/starknet/swapWatchdog.ts")});
H.resetRouteHealth();
let mode = "down", fails = 0, passes = 0, skipped = 0; const events = [];
const probes = [
  { route: "a", run: async () => { if (mode === "down") throw new Error("HTTP 503"); }, onFail: () => fails++, onPass: () => passes++ },
  { route: "hung", run: () => new Promise(() => {}) },
  { route: "s", skip: () => true, run: async () => { skipped++; } },
];
const log = (e) => events.push(e.kind + ":" + e.route);
const r1 = await W.runSwapWatchdog(probes, log, 50);
const r2 = await W.runSwapWatchdog(probes, log, 50);
const benched = H.routeBenched("a") && H.routeBenched("hung");
mode = "up";
const r3 = await W.runSwapWatchdog(probes, log, 50);
console.log(JSON.stringify({ r1: r1.map((x) => [x.route, x.ok, x.err]), benched, after: H.routeBenched("a"), fails, passes, skipped, events, hungErr: r2.find((x) => x.route === "hung").err, skipFlag: r3.find((x) => x.route === "s").skipped }));`);
  assert.deepEqual(r.r1[0], ["a", false, "HTTP 503"]);
  assert.equal(r.benched, true);
  assert.equal(r.after, false);
  assert.equal(r.fails, 2);
  assert.equal(r.passes, 1);
  assert.equal(r.skipped, 0, "a skipped probe sends nothing");
  assert.equal(r.skipFlag, true);
  assert.match(r.hungErr, /no answer in 50 ms/);
  assert.deepEqual(r.events, ["bench:a", "bench:hung", "unbench:a"]);
});

test("watchdog probes: every configured RPC node, AVNU, Ekubo quoter + index, the router, two end-to-end quotes; AVNU skipped while a 429 wait holds (its own or the gate's)", () => {
  const r = run(`
const W = await import(${M("lib/server/starknet/swapWatchdog.ts")});
const R = await import(${M("lib/server/starknet/rpc.ts")});
const B = await import(${M("lib/server/starknet/avnuBench.ts")});
const G = ${GATE} ? await import(${M("lib/server/starknet/avnuGate.ts")}) : null;
const ps = W.defaultProbes();
const avnu = ps.find((p) => p.route === "avnu-api");
const skipBefore = avnu.skip();
// the probe itself: a 429 with Retry-After starts the wait, and the next round sends nothing
let sent = 0, status = 429;
globalThis.fetch = async () => (sent++, new Response(status === 200 ? JSON.stringify([{ buyAmount: "0x5" }]) : "[]", { status, headers: status === 429 ? { "retry-after": "60" } : {} }));
const refused = await avnu.run().then(() => "", (e) => e.message);
const skipDuring = avnu.skip(), waitMs = B.avnuBenchedForMs(), statWait = W.swapWatchdogStats().avnuBenchedForMs > 0;
const round = await W.runSwapWatchdog([avnu], () => {}, 500); const sentInRound = sent - 1;
B.resetAvnuBench(); status = 200;
const skipAfter = avnu.skip(); const passed = await avnu.run().then(() => true, () => false);
// no Retry-After: 15 s, doubling per refusal in a row, 5 min at most
B.resetAvnuBench(); const w1 = B.noteAvnuRefused(null), w2 = B.noteAvnuRefused(null); let cap = 0; for (let i = 0; i < 12; i++) cap = B.noteAvnuRefused(null);
B.resetAvnuBench();
// the request gate's wait, where the tree has the gate
let gateSkip = null;
if (G) { globalThis.__snAvnu.until = Date.now() + 60_000; gateSkip = avnu.skip(); globalThis.__snAvnu.until = 0; }
console.log(JSON.stringify({ routes: ps.map((p) => p.route), nodes: R.starknetNodesConfigured().length, skipBefore, refused, skipDuring, waitMs, statWait, skipped: round[0]?.skipped === true, sentInRound, skipAfter, passed, w1, w2, cap, gateSkip, end: avnu.skip() }));`);
  const rpc = r.routes.filter((x) => x.startsWith("rpc:"));
  assert.equal(rpc.length, r.nodes);
  for (const x of ["avnu-api", "ekubo-quoter", "ekubo-index", "starkpad-router", "plan:STRK-USDC", "plan:STRK-STARKPAD"]) assert.ok(r.routes.includes(x), x);
  assert.equal(r.skipBefore, false);
  assert.match(r.refused, /HTTP 429/);
  assert.equal(r.skipDuring, true, "a Retry-After wait is never added to");
  assert.ok(r.waitMs > 55_000 && r.waitMs <= 60_000, "Retry-After is the wait");
  assert.equal(r.statWait, true);
  assert.equal(r.skipped, true);
  assert.equal(r.sentInRound, 0, "a skipped round sends AVNU nothing");
  assert.equal(r.skipAfter, false);
  assert.equal(r.passed, true);
  assert.deepEqual([r.w1, r.w2, r.cap], [15_000, 30_000, 300_000]);
  if (GATE) assert.equal(r.gateSkip, true, "the gate's own Retry-After wait is never added to");
  assert.equal(r.end, false);
});

test("swap API rescue: one retry for a transient failure within budget, none for a market answer; a curve token is named instead of 'no route'", () => {
  const r = run(`
const S = await import(${M("lib/server/starknet/swapRescue.ts")});
let n = 0;
const flaky = () => (++n === 1 ? Promise.reject(Object.assign(new Error("couldn't reach Starknet - try again"), { status: 503 })) : Promise.resolve("ok"));
const a = await S.planWithRetry(flaky, { pauseMs: 1 }); const aCalls = n;
n = 0; const b = await S.planWithRetry(() => (++n, Promise.reject(Object.assign(new Error("no route for that pair right now"), { status: 400 }))), { pauseMs: 1 }).catch((e) => e.message); const bCalls = n;
n = 0; let t = 0; const c = await S.planWithRetry(() => (++n, (t += 5000), Promise.reject(Object.assign(new Error("x"), { status: 503 }))), { pauseMs: 1, now: () => t }).catch((e) => e.message); const cCalls = n;
const noRoute = Object.assign(new Error("no route for that pair right now"), { status: 400 });
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const asked = [];
const curveOf = async (t) => (asked.push(t), BigInt(t) === 0xabcn ? { symbol: "KENDRICK" } : null);
const e1 = await S.explainNoRoute(noRoute, STRK, "0xabc", curveOf);
const e2 = await S.explainNoRoute(noRoute, STRK, "0xdef", curveOf);
const other = new Error("not enough STRK in this wallet");
const e3 = await S.explainNoRoute(other, STRK, "0xabc", curveOf);
console.log(JSON.stringify({ a, aCalls, b, bCalls, c, cCalls, e1: [e1.message, e1.status, e1.curveToken], e2same: e2 === noRoute, e3same: e3 === other, strkAsked: asked.some((x) => BigInt(x) === BigInt(STRK)), t503: S.isTransientQuoteError({ status: 503 }), t400: S.isTransientQuoteError({ status: 400, message: "pick two Starknet tokens" }) }));`);
  assert.equal(r.a, "ok");
  assert.equal(r.aCalls, 2);
  assert.equal(r.bCalls, 1, "a market answer is never retried");
  assert.match(r.b, /no route/);
  assert.equal(r.cCalls, 1, "no retry once the budget is spent");
  assert.match(r.e1[0], /KENDRICK still trades on its STARKPad bonding curve/);
  assert.equal(r.e1[1], 409);
  assert.equal(BigInt(r.e1[2]), 0xabcn);
  assert.equal(r.e2same, true);
  assert.equal(r.e3same, true, "only 'no route' is explained");
  assert.equal(r.strkAsked, false, "a core token is never looked up as a curve");
  assert.equal(r.t503, true);
  assert.equal(r.t400, false);
});

test("swap box: one quiet retry for a transient failure, none for a trade answer", async () => {
  const Q = await import(WEB + "lib/starknet/quoteRetry.ts");
  for (const m of ["couldn't reach Starknet - try again", "the network is slow to answer - try again in a moment", "request failed (502)", "request failed (504)", "starknet swap failed", "Failed to fetch", "Load failed"]) assert.ok(Q.isTransientQuoteMessage(m), m);
  for (const m of ["no route for that pair right now", "not enough STRK in this wallet", "request failed (400)", "slippage: 0.1% to 20%, or auto", "KENDRICK still trades on its STARKPad bonding curve"]) assert.ok(!Q.isTransientQuoteMessage(m), m);
  let n = 0;
  assert.equal(await Q.quoteWithOneRetry(async () => { if (++n === 1) throw new Error("request failed (503)"); return 7; }, 1), 7);
  assert.equal(n, 2);
  n = 0;
  await assert.rejects(Q.quoteWithOneRetry(async () => { n++; throw new Error("no route for that pair right now"); }, 1), /no route/);
  assert.equal(n, 1);
});

test("wiring: the API uses the rescue, the box the retry, the server boots the watchdog; held files untouched by it", () => {
  const api = readFileSync(WEB + "app/api/starknet/swap/route.ts", "utf8");
  assert.match(api, /planWithRetry\(\(\) => planRouted\(/);
  assert.match(api, /await planSwap\(r as Parameters<typeof planSwap>\[0\]/);
  assert.match(api, /explainNoRoute\(e0, b\.sell, b\.buy, curveOnPad\)/);
  assert.match(api, /curveToken: e\.curveToken/);
  assert.equal((readFileSync(WEB + "components/starknet/SwapBox.tsx", "utf8").match(/quoteWithOneRetry\(\(\) => postJson/g) ?? []).length, 3);
  assert.match(readFileSync(WEB + "instrumentation.ts", "utf8"), /bootSwapWatchdog\(\)/);
  for (const f of ["aggregator", "swap", "router", "prices", "outputValue"]) assert.doesNotMatch(readFileSync(WEB + `lib/server/starknet/${f}.ts`, "utf8"), /routeHealth|swapWatchdog|avnuBench/, f);
  // the watchdog and everything it loads statically build without the AVNU gate
  for (const f of ["lib/server/starknet/swapWatchdog.ts", "lib/server/starknet/avnuBench.ts", "lib/server/starknet/swapRescue.ts", "lib/server/starknet/ekuboPools.ts", "lib/server/starknet/rpc.ts", "lib/starknet/routeHealth.ts", "lib/starknet/aggregator.ts"]) assert.doesNotMatch(readFileSync(WEB + f, "utf8"), /from "[^"]*avnuGate"|import\("[^"]*avnuGate"\)/, f);
});
