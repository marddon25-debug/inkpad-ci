// Starknet background lane under load (2026-12-14: 232 background RPC waiters after a restart, 22 of 111 watchdog quotes
// timed out at 8 s, 91 tokens' terminal market reads pending past 25 s). Pinned:
// - a background read is NEVER rejected for load. Staging 2026-12-14: rejecting ("shedding") queued background reads
//   rejected the shared promises they belonged to (a launch lookup, a memo), and a user quote that joined one answered
//   400 in 0.1 s. A user read that joins a background-started memo or flight gets its value, cold start included;
// - users never wait behind background work at a node (background holds at most cap - 1, a freed slot goes to a user);
// - backpressure instead: past BG_BACKLOG background waiters, and for a token whose market read missed its deadline,
//   background terminal computes start no market read (they use the last landed one); a user's page always reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "" } }).trim().split("\n").at(-1));
const M = (f) => JSON.stringify(WEB + f);

test("cold start, background queue far past the backlog: a user read joining a background-started memo or flight gets its value, never an error; every background read finishes", () => {
  const r = run(`
const R = await import(${M("lib/server/starknet/rpc.ts")});
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const errs = [];
process.on("unhandledRejection", (e) => errs.push(String(e?.name ?? e)));
// background holds its BG_MAX slots with slow reads, then queues far past BG_BACKLOG
const slow = () => R.rpcSlot(() => sleep(30).then(() => "slow"));
const fill = Array.from({ length: R.BG_MAX }, () => R.snBackground(slow));
// a plain memo (as getLaunch / tokenMeta / a pool list): the first caller is background work
const memo = new Map();
const read = (k) => { if (!memo.has(k)) memo.set(k, R.rpcSlot(async () => { await sleep(5); return "v:" + k; })); return memo.get(k); };
// a single-flight over snShared (as tokenMarket's inflight map): background started it, a user promotes and joins it
const flights = new Map();
const flight = (k, f) => { if (!flights.has(k)) flights.set(k, R.snShared(k, f)); return flights.get(k); };
const N = R.BG_BACKLOG * 3;
const bg = Array.from({ length: N }, (_, i) => R.snBackground(() => (i % 2 ? read("k" + i) : flight("s" + i, () => R.rpcSlot(async () => "s:" + i)))));
await sleep(5);
const backlogged = R.snBgBacklogged(), queued = R.rpcSlotStats().bgWaiting;
// a user's quote joins a queued background memo AND a queued background flight
const t0 = Date.now();
R.snPromote("s" + (N - 2));
const [m, f] = await Promise.all([read("k" + (N - 1)).then((v) => v, (e) => "ERR " + e?.name), flight("s" + (N - 2), () => R.rpcSlot(async () => "x")).then((v) => v, (e) => "ERR " + e?.name)]);
const userMs = Date.now() - t0;
const settled = await Promise.allSettled([...fill, ...bg]);
await sleep(5);
console.log(JSON.stringify({ backlogged, queued, backlog: R.BG_BACKLOG, m, f, userMs, rejected: settled.filter((x) => x.status === "rejected").length, after: R.snBgBacklogged(), end: R.rpcSlotStats(), errs }));
process.exit(0);`);
  assert.ok(r.queued > r.backlog, `the background queue was past the backlog: ${r.queued}`);
  assert.equal(r.backlogged, true);
  assert.equal(r.m, "v:k" + (r.backlog * 3 - 1), "the user got the background memo's value");
  assert.equal(r.f, "s:" + (r.backlog * 3 - 2), "the user got the background flight's value");
  assert.equal(r.rejected, 0, "no background read is ever rejected for load");
  assert.deepEqual(r.errs, []);
  assert.equal(r.after, false);
  assert.deepEqual(r.end, { inflight: 0, bgInflight: 0, waiting: 0, bgWaiting: 0 });
});

test("rpc.ts has no load rejection path", () => {
  const src = readFileSync(WEB + "lib/server/starknet/rpc.ts", "utf8");
  assert.doesNotMatch(src, /SnShedError|shedBg|BG_STALE_MS|BG_QUEUE_MAX/);
});

test("node slots: background holds at most cap - 1, a freed slot goes to a waiting user first", () => {
  const r = run(`
const R = await import(${M("lib/server/starknet/rpc.ts")});
const url = "https://starknet-rpc.publicnode.com"; // cap 4
const holds = [];
const started = [];
const take = (bg, tag) => (bg ? R.snBackground : (f) => f())(() => R.nodeSlotForTests(url, async () => { started.push(tag); await new Promise((ok) => holds.push(ok)); }));
for (let i = 0; i < 4; i++) void take(true, "bg" + i);
await new Promise((r) => setTimeout(r, 5));
const s1 = R.nodeSlotStats(url);
void take(false, "u0"); // the slot background left free
await new Promise((r) => setTimeout(r, 5));
const s2 = R.nodeSlotStats(url);
void take(true, "bgLate"); void take(false, "u1");
await new Promise((r) => setTimeout(r, 5));
holds.shift()(); // bg0 finishes: the user waiting goes first, not the earlier background waiter
await new Promise((r) => setTimeout(r, 5));
console.log(JSON.stringify({ s1, s2, started }));
process.exit(0);`);
  assert.deepEqual(r.s1, { n: 3, bgN: 3, wait: 0, bgWait: 1 }, "background holds at most cap - 1");
  assert.equal(r.s2.n, 4);
  assert.deepEqual(r.started.slice(0, 4), ["bg0", "bg1", "bg2", "u0"]);
  assert.equal(r.started[4], "u1", "the freed slot went to the user, not bg3/bgLate");
});

test("market cooldown + wait plan (backpressure for background only)", async () => {
  const D = await import(WEB + "lib/starknet/marketDeadline.ts");
  const c = D.cooldowns(1_000, 2);
  assert.equal(c.active("a", 0), false);
  c.mark("a", 0);
  assert.equal(c.active("a", 500), true);
  assert.equal(c.active("a", 1_000), false, "expires");
  c.mark("a", 0); c.mark("b", 0); c.mark("c", 0);
  assert.equal(c.active("a", 1), false, "bounded: the oldest key goes");
  assert.equal(c.active("c", 1), true);
  const W = { mode: "wait", ms: D.SN_MARKET_WAIT_MS };
  assert.deepEqual(D.marketWaitPlan({ cooled: false, background: true }), W);
  assert.deepEqual(D.marketWaitPlan({ cooled: false, background: false, backlogged: true }), W, "a user's page always reads");
  assert.deepEqual(D.marketWaitPlan({ cooled: false, background: true, backlogged: true }), { mode: "cached" }, "backed-up background starts no read");
  assert.deepEqual(D.marketWaitPlan({ cooled: true, background: true }), { mode: "cached" });
  assert.deepEqual(D.marketWaitPlan({ cooled: true, background: false }), { mode: "wait", ms: D.SN_MARKET_COOL_WAIT_MS });
  assert.ok(D.SN_MARKET_COOL_WAIT_MS <= 3_000);
});

test("terminal wiring: cooled / backlogged background reads use the last landed read; cooldown marked on a late read", () => {
  const src = readFileSync(WEB + "lib/server/terminal.ts", "utf8");
  assert.match(src, /marketWaitPlan\(\{ cooled: snMarketCool\.active\(address\), background: snInBackground\(\), backlogged: snBgBacklogged\(\) \}\)/);
  assert.match(src, /snMarketCool\.mark\(address\)/);
  assert.match(src, /\.then\(\(v\) => v \?\? tokenMarketCached\(address\)\)/);
  assert.match(readFileSync(WEB + "lib/server/starknet/market.ts", "utf8"), /export function tokenMarketCached\(token: string\)/);
});
