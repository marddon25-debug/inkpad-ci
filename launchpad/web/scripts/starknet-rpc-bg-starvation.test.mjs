// The 2026-12-06 12:49 UTC Starknet tape freeze: rpcSlot gave every freed slot to a waiting user request, so a
// steady queue of page polls (load 27) never let a background request (the trade indexer, the quote warmer) run
// again. Every tape froze, and quotes awaiting a price read the warmer had started timed out at a flat 4 s.
// Pinned: background keeps progressing under a saturating user load, nothing is left waiting with free slots,
// and the cap holds (slots are granted, never re-checked, so a wake-up can't be lost).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } }).trim().split("\n").at(-1));

test("rpcSlot: background work keeps finishing while users keep every slot busy and a queue waiting", () => {
  const r = run(`
const R = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
let stop = false, fgDone = 0, maxIn = 0, maxQ = 0, bgDuring = 0;
const tick = () => { const s = R.rpcSlotStats(); maxIn = Math.max(maxIn, s.inflight); };
const user = async () => { while (!stop) { await R.rpcSlot(async () => { tick(); await new Promise((r) => setTimeout(r, 15)); }); fgDone++; } };
const users = Array.from({ length: 40 }, user); // 40 pollers > 20 slots: a user queue is always waiting
const q = setInterval(() => { maxQ = Math.max(maxQ, R.rpcSlotStats().waiting); }, 5);
const bgDone = [];
const bg = Array.from({ length: 12 }, (_, i) => R.snBackground(() => R.rpcSlot(async () => { tick(); await new Promise((r) => setTimeout(r, 15)); })).then(() => { if (!stop) bgDuring++; bgDone.push(i); }));
await new Promise((r) => setTimeout(r, 1200));
stop = true; clearInterval(q);
await Promise.all([...users, ...bg]);
console.log(JSON.stringify({ bgDuring, fgDone, maxIn, maxQ, end: R.rpcSlotStats() }));`);
  assert.ok(r.maxQ > 0, "the user queue was saturated (the live condition)");
  assert.equal(r.bgDuring, 12, `every background call finished during the user storm (old code: 0), got ${r.bgDuring}`);
  assert.ok(r.fgDone > 500, `users still got most of the slots: ${r.fgDone}`);
  assert.ok(r.maxIn <= 20, `never more than MAX_INFLIGHT in flight: ${r.maxIn}`);
  assert.deepEqual(r.end, { inflight: 0, bgInflight: 0, waiting: 0, bgWaiting: 0 }, "nothing left holding or waiting");
});

test("rpcSlot: a burst of 200 mixed calls all settle, cap and background cap hold", () => {
  const r = run(`
const R = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
let maxIn = 0, maxBg = 0;
const job = (ms) => R.rpcSlot(async () => { const s = R.rpcSlotStats(); maxIn = Math.max(maxIn, s.inflight); maxBg = Math.max(maxBg, s.bgInflight); await new Promise((r) => setTimeout(r, ms)); });
const all = Array.from({ length: 200 }, (_, i) => (i % 3 ? job(1 + (i % 7)) : R.snBackground(() => job(1 + (i % 5)))));
const t = await Promise.race([Promise.all(all).then(() => "ok"), new Promise((r) => setTimeout(() => r("stalled"), 5000))]);
console.log(JSON.stringify({ t, maxIn, maxBg, bgMax: R.BG_MAX, end: R.rpcSlotStats() }));`);
  assert.equal(r.t, "ok");
  assert.ok(r.maxIn <= 20 && r.maxBg <= r.bgMax, JSON.stringify(r));
  assert.deepEqual(r.end, { inflight: 0, bgInflight: 0, waiting: 0, bgWaiting: 0 });
});

test("cold-indexer storm: 328 background computes never take a user's slot; a quote stays under 2 s; a polled token's flight is promoted", () => {
  const r = run(`
const R = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let maxBg = 0, maxIn = 0;
const call = (ms) => R.rpcSlot(async () => { const s = R.rpcSlotStats(); maxBg = Math.max(maxBg, s.bgInflight); maxIn = Math.max(maxIn, s.inflight); await sleep(ms); });
// the indexer, cold: 328 streams, each a shared terminal compute of 5 sequential reads
const flights = Array.from({ length: 328 }, (_, i) => R.snBackground(() => R.snShared("term:starknet|" + i, async () => { for (let k = 0; k < 5; k++) await call(40); })));
await sleep(100);
// a person's quote: 8 sequential reads
let t0 = Date.now();
for (let k = 0; k < 8; k++) await call(40);
const quoteMs = Date.now() - t0;
// a person polls token 300 (its flight is still queued in the background lane): only that flight is promoted
t0 = Date.now();
R.snPromote("term:starknet|300");
await flights[300];
const promotedMs = Date.now() - t0;
const bgDuring = R.rpcSlotStats().bgInflight;
// background work can't promote anything
R.snBackground(async () => R.snPromote("term:starknet|301"));
await Promise.all(flights);
console.log(JSON.stringify({ quoteMs, promotedMs, maxBg, maxIn, bgDuring, end: R.rpcSlotStats() }));`);
  assert.ok(r.quoteMs < 2000, `quote under 2 s during the storm: ${r.quoteMs} ms`);
  assert.ok(r.quoteMs < 600, `in fact it barely waits (8 x 40 ms): ${r.quoteMs} ms`);
  assert.ok(r.maxBg <= 6, `the storm never holds more than BG_MAX: ${r.maxBg}`);
  assert.ok(r.maxIn <= 20);
  assert.ok(r.promotedMs < 2000, `the polled token's flight finished at user priority: ${r.promotedMs} ms`);
  assert.deepEqual(r.end, { inflight: 0, bgInflight: 0, waiting: 0, bgWaiting: 0 });
});

test("shared flights: started by a user = user lane; by background = background until promoted; nested reads follow", () => {
  const r = run(`
const R = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
const bgNow = () => R.rpcSlot(async () => R.rpcSlotStats().bgInflight);
const userStarted = await R.snShared("k1", () => bgNow());
const bgStarted = await R.snBackground(() => R.snShared("k2", () => bgNow()));
let gate; const held = new Promise((r) => (gate = r));
const p = R.snBackground(() => R.snShared("k3", async () => { await held; return R.snShared("k3-inner", () => bgNow()); }));
R.snPromote("k3"); gate();
const promotedNested = await p;
console.log(JSON.stringify({ userStarted, bgStarted, promotedNested }));`);
  assert.equal(r.userStarted, 0);
  assert.equal(r.bgStarted, 1);
  assert.equal(r.promotedNested, 0, "a read started inside a promoted flight is at user priority too");
  const fs_ = fs;
  const market = fs_.readFileSync(WEB + "lib/server/starknet/market.ts", "utf8");
  assert.match(market, /snPromote\(`mkt:\$\{t\}`\);/);
  assert.match(market, /inflight\.set\(t, snShared\(`mkt:\$\{t\}`, \(\) => refresh\(t, prev, c\)\)/);
  assert.match(market, /inflight\.set\(t, snShared\(`mkt:\$\{t\}`, \(\) => full\(t, extraQuotes, maxTrades, hit\)\)/);
  assert.match(market, /const p = snShared\(`mkt:\$\{t\}`, \(\) => full\(t, extraQuotes, maxTrades, hit, true\)\)/);
  const term = fs_.readFileSync(WEB + "lib/server/terminal.ts", "utf8");
  assert.match(term, /const snCached = swrCache<\[\], TerminalData>\(\(key\) => snShared\(`term:\$\{key\}`, \(\) => compute\(key\)\)/);
  assert.match(term, /snPromote\(`term:\$\{k\}`\);/);
});

// 2026-12-06 18:xx: page reads took 7-30 s while Alchemy had room. The node was chosen before the wait for a pool slot,
// so a request granted a slot later still went to the node it picked earlier (now full) and held its slot waiting there.
test("snRpc: the node is chosen once the slot is granted, so a full node never holds a slot while another has room", () => {
  const r = run(`
const R = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
const per = {}; let maxIn = 0;
globalThis.fetch = async (url, init) => {
  per[url] = (per[url] ?? 0) + 1;
  maxIn = Math.max(maxIn, R.rpcSlotStats().inflight);
  const slow = String(url).includes("publicnode") ? 300 : 20;
  await new Promise((r) => setTimeout(r, slow));
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200, headers: { "content-type": "application/json" } });
};
const t0 = Date.now();
await Promise.all(Array.from({ length: 120 }, () => R.snRpc("starknet_blockNumber", [])));
console.log(JSON.stringify({ ms: Date.now() - t0, per, maxIn, end: R.rpcSlotStats() }));`);
  const alchemy = Object.entries(r.per).find(([u]) => u.includes("alchemy"))?.[1] ?? 0;
  assert.ok(alchemy > 60, `the fast node took most of the burst: ${JSON.stringify(r.per)}`);
  assert.ok(r.ms < 2500, `120 reads settled quickly instead of queueing behind the slow node: ${r.ms} ms`);
  assert.ok(r.maxIn <= 20, JSON.stringify(r));
  assert.deepEqual(r.end, { inflight: 0, bgInflight: 0, waiting: 0, bgWaiting: 0 });
});
