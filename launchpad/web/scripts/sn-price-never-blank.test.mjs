// Owner 2026-12-14: "sometimes it shows no answer for the price, so make sure it never goes like that for swaps or
// anything in the launchpad". Pinned:
// - the swap box never says "no answer": a slow quote keeps the last price on screen ("Getting the price…") and is asked
//   again with backoff; only a reason about the trade itself (no route, balance) is final; send() still re-quotes;
// - a "no route" for a pair that routed in the last 30 min is the network (held swap.ts answers "no route" when every
//   venue's leg timed out): 503, planned once more, never a final 400;
// - the order ticket's public price answers a token no page has loaded (budgeted cold read), and when a read misses its
//   budget it answers the last good price with its age (10 min at most); null only when there never was one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const WEB = new URL("../", import.meta.url).pathname;
const read = (f) => readFileSync(WEB + f, "utf8");
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://rpc.test/", LIVE_ORDERS: "1" } }).trim().split("\n").at(-1));
const M = (f) => JSON.stringify(WEB + f);

test("swap box: a slow quote is 'slow' with backoff (1.5 s .. 20 s), never 'no answer'; a trade reason is final", async () => {
  const Q = await import(WEB + "lib/starknet/quoteRetry.ts");
  assert.doesNotMatch(Q.QUOTE_SLOW_MSG, /no answer/i);
  assert.equal(Q.isTransientQuoteMessage(Q.QUOTE_SLOW_MSG), true);
  assert.deepEqual([0, 1, 2, 3, 4, 9].map((n) => Q.quoteFailure(Q.QUOTE_SLOW_MSG, n)), [1_500, 3_000, 6_000, 12_000, 20_000, 20_000].map((ms) => ({ kind: "slow", retryInMs: ms })));
  for (const m of ["couldn't reach Starknet - try again", "request failed (503)", "Failed to fetch"]) assert.equal(Q.quoteFailure(m, 0).kind, "slow", m);
  for (const m of ["no route for that pair right now", "Not enough STRK", "nobody has bought ABC yet: its pool holds no STRK to sell into"]) assert.deepEqual(Q.quoteFailure(m, 0), { kind: "final" }, m);
});

test("swap box wiring: the timeout says the network is slow; a slow failure keeps the plan / estimate and retries", () => {
  const src = read("components/starknet/SwapBox.tsx");
  assert.doesNotMatch(src, /No answer from the price servers/);
  assert.match(src, /rej\(new Error\(QUOTE_SLOW_MSG\)\)/);
  const fail = src.slice(src.indexOf("const fail = (e: unknown)"), src.indexOf("try {", src.indexOf("const fail = (e: unknown)")));
  const slow = fail.slice(fail.indexOf('if (f.kind === "slow")'), fail.indexOf("slowTries.current = 0;"));
  assert.match(slow, /slowTimer\.current = setTimeout\(\(\) => \{ if \(key === keyRef\.current\) void quote\(\); \}, f\.retryInMs\);/);
  assert.doesNotMatch(slow, /setPlan\(null\)|setErr\(/, "a slow quote drops nothing and shows no error");
  // signing still needs a fresh plan: send() re-quotes one older than 20 s (unchanged)
  assert.match(src, /const p = current \? plan : await quote\(\);/);
});

test("server: 'no route' for a pair that routed recently is a slow network (503, retried), either direction, 30 min", () => {
  const r = run(`
const R = await import(${M("lib/server/starknet/swapRescue.ts")});
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", PAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const nr = Object.assign(new Error("no route for that pair right now"), { status: 400 });
const before = R.noRouteAsSlow(nr, STRK, PAD) === nr;
R.markRouted(STRK, PAD, 1_000);
const e = R.noRouteAsSlow(nr, PAD, STRK, 1_000 + 60_000);
const late = R.noRouteAsSlow(nr, STRK, PAD, 1_000 + R.ROUTED_RECENT_MS + 1) === nr;
const other = Object.assign(new Error("Not enough STRK"), { status: 400 });
let calls = 0;
const plan = await R.planWithRetry(async () => { calls++; if (calls === 1) throw R.noRouteAsSlow(nr, STRK, PAD, 1_000 + 1_000); return "ok"; }, { pauseMs: 1 });
console.log(JSON.stringify({ before, status: e.status, msg: e.message, transient: R.isTransientQuoteError(e), late, otherSame: R.noRouteAsSlow(other, STRK, PAD, 2_000) === other, plan, calls }));
process.exit(0);`);
  assert.equal(r.before, true, "an unknown pair keeps its 'no route'");
  assert.equal(r.status, 503);
  assert.doesNotMatch(r.msg, /no answer|no route/i);
  assert.equal(r.transient, true);
  assert.equal(r.late, true, "after 30 min a 'no route' is believed again");
  assert.equal(r.otherSame, true);
  assert.deepEqual([r.plan, r.calls], ["ok", 2], "planned once more");
  const route = read("app/api/starknet/swap/route.ts");
  assert.match(route, /markRouted\(r\.sell, r\.buy\);/);
  assert.match(route, /throw noRouteAsSlow\(e, r\.sell, r\.buy\);/);
  assert.equal((route.match(/planWithRetry\(\(\) => planRouted\(/g) ?? []).length, 2, "quotes and plans to sign both");
  assert.match(read("lib/server/starknet/swapWatchdog.ts"), /markRouted\(STRK\.address, buy\)/);
});

test("order ticket price: a never-loaded non-curve token is answered; a missed read answers the last good price with its age", () => {
  const r = run(`
const C = await import(${M("lib/server/starknet/conditions.ts")});
C.snPublicQuoteResetForTests();
const tok = "0x00e33356072418951fdf3312e3e2eef99abf6d7e12df6ff956082d3e178dde2a";
let t = 1_000_000, answer = { priceUsd: 0.5, mcapUsd: 500_000 }, asked = 0;
const deps = { now: () => t, order: async () => (asked++, answer) };
C.snNotCurveForTests(tok, t + 3_600_000); // marked "not a curve token" by an earlier slow read
const first = await C.snPublicQuote(tok, deps);
answer = null; t += 90_000;
const missed = await C.snPublicQuote(tok, deps);
t += C.PUBLIC_STALE_MS;
const tooOld = await C.snPublicQuote(tok, deps);
// the cold budget: tokens no page loaded, marked not-curve, no memo: PUBLIC_COLD_PER_MIN reads a minute, then none
C.snPublicQuoteResetForTests(); asked = 0; answer = null;
for (let i = 0; i < 30; i++) { const a = "0x" + (i + 1).toString(16).padStart(63, "0"); C.snNotCurveForTests(a, t + 3_600_000); await C.snPublicQuote(a, deps); }
console.log(JSON.stringify({ first, missed, tooOld, coldAsked: asked, perMin: C.PUBLIC_COLD_PER_MIN }));
process.exit(0);`);
  assert.deepEqual(r.first, { priceUsd: 0.5, mcapUsd: 500_000 }, "its first ask is answered");
  assert.deepEqual(r.missed, { priceUsd: 0.5, mcapUsd: 500_000, ageS: 90 }, "a missed read: the last good price, with its age");
  assert.equal(r.tooOld, null, "never older than PUBLIC_STALE_MS");
  assert.equal(r.coldAsked, r.perMin, "cold reads stay inside the per-minute budget");
});

test("no Starknet launchpad screen says 'no answer' to a user", () => {
  const walk = (d) => readdirSync(WEB + d).flatMap((f) => { const p = join(d, f); return statSync(WEB + p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) ? [p] : []; });
  const lit = /(["'`])(?:(?!\1).)*\bno answer\b(?:(?!\1).)*\1/i;
  const hits = walk("components/starknet").filter((f) => read(f).split("\n").some((l) => !/^\s*(\/\/|\*|\{\/\*)/.test(l) && lit.test(l)));
  assert.deepEqual(hits, []);
});

test("held swap.ts (coordinator's u95 edit): every venue leg timing out is a 503 'slow', never a final 'no route'", async () => {
  const src = read("lib/server/starknet/swap.ts");
  // boxed(): onLate fires only when the timer wins, never on a fast answer or a fast failure
  const b = src.slice(src.indexOf("function boxed<T>"), src.indexOf("\n}\n", src.indexOf("function boxed<T>")) + 2);
  const ts = (await import("typescript")).default;
  const boxed = new Function(ts.transpileModule(b + "\nreturn boxed;", { compilerOptions: { target: "es2022" } }).outputText)();
  let late = 0;
  const on = () => { late++; };
  assert.equal(await boxed(Promise.resolve(1), 50, 0, on), 1);
  assert.equal(await boxed(Promise.reject(new Error("x")), 50, 0, on), 0);
  assert.equal(late, 0, "an answer or a fast failure is not 'late'");
  assert.equal(await boxed(new Promise(() => {}), 20, 7, on), 7);
  assert.equal(late, 1);
  // the venue legs report their timeouts; the 503 comes before the 400, after the real "nobody has bought" answer
  // the Ekubo pool leg is pure RPC (the slow part on 2026-12-14 22:50): its timeout counts too
  const poolLeg = src.slice(src.indexOf("const poolP = boxed("), src.indexOf("const ekProbeOf"));
  assert.match(poolLeg, /\}\)\(\), LEG_MS, null, legLate\);/);
  assert.ok(src.indexOf("const legLate") > 0 && src.indexOf("const legLate") < src.indexOf("const poolP = boxed("), "legLate is declared before the pool leg");
  for (const leg of ["boxed(avnuCalls(taker, sellA, buyA, amountIn, fee), LEG_MS, null, legLate)", "boxed(planRoute(sellA, buyA, ekIn, router), LEG_MS, null as RouterPlan | null, legLate)", "boxed(ekuboRouted(sellA, buyA, ekIn), LEG_MS, null, legLate)"]) assert.ok(src.includes(leg), leg);
  const none = src.slice(src.indexOf("if (!candidates.length) {"), src.indexOf('throw bad("no route for that pair right now");', src.indexOf("if (!candidates.length) {")));
  assert.match(none, /nobody has bought[\s\S]*if \(legTimeouts > 0\) throw Object\.assign\(new Error\("the network is slow to answer - try again in a moment"\), \{ status: 503, expose: true \}\);\s*$/);
  // and the client treats that text as transient (kept price + backoff), the API as retryable
  const Q = await import(WEB + "lib/starknet/quoteRetry.ts");
  assert.equal(Q.quoteFailure("the network is slow to answer - try again in a moment", 0).kind, "slow");
});
