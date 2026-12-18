// AVNU breaker (2026-12-06 12:49 UTC: AVNU 429'd this server's IP and nothing backed off; each user quote makes
// 4-6 AVNU calls and every open swap box re-quotes every 20 s). Pinned: a 429 benches every AVNU call (local 429
// at once, no request sent), Retry-After is honoured, the bench doubles and resets on a good answer, in-flight cap,
// and every AVNU call outside prices.ts goes through it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } }).trim().split("\n").at(-1));

test("avnuFetch: 429 benches every call without sending; Retry-After; doubling; reset; cap", () => {
  const r = run(`
let sent = 0, maxIn = 0, now = 0, mode = "429", ra = null;
globalThis.fetch = async () => { sent++; now++; maxIn = Math.max(maxIn, now); await new Promise((r) => setTimeout(r, 5)); now--; return new Response("[]", { status: mode === "429" ? 429 : 200, headers: ra ? { "retry-after": ra } : {} }); };
const G = await import(${JSON.stringify(WEB + "lib/server/starknet/avnuGate.ts")});
const a = await G.avnuFetch("https://x/quotes");
const b = await Promise.all(Array.from({ length: 50 }, () => G.avnuFetch("https://x/quotes")));
const afterBench = { sent, status: a.status, local: b.every((x) => x.status === 429 && x.headers.get("x-avnu-gate") === "benched"), bench1: G.avnuGateStats().benchedForMs };
globalThis.__snAvnu.until = 0; await G.avnuFetch("https://x/quotes"); const bench2 = G.avnuGateStats().benchedForMs;
globalThis.__snAvnu.until = 0; ra = "120"; await G.avnuFetch("https://x/quotes"); const benchRa = G.avnuGateStats().benchedForMs; ra = null;
globalThis.__snAvnu.until = 0; mode = "ok"; const ok = await G.avnuFetch("https://x/quotes"); const strikes = G.avnuGateStats().strikes;
sent = 0; maxIn = 0; await Promise.all(Array.from({ length: 30 }, () => G.avnuFetch("https://x/quotes")));
console.log(JSON.stringify({ afterBench, bench2, benchRa, okStatus: ok.status, strikes, sentCap: sent, maxIn, max: G.AVNU_MAX }));`);
  assert.equal(r.afterBench.sent, 1, "one real request, then nothing sent while benched");
  assert.equal(r.afterBench.status, 429);
  assert.ok(r.afterBench.local);
  assert.ok(r.afterBench.bench1 > 14_000 && r.afterBench.bench1 <= 15_000, `first bench ~15 s: ${r.afterBench.bench1}`);
  assert.ok(r.bench2 > 29_000 && r.bench2 <= 30_000, `second refusal in a row doubles: ${r.bench2}`);
  assert.ok(r.benchRa > 119_000 && r.benchRa <= 120_000, `Retry-After honoured: ${r.benchRa}`);
  assert.equal(r.okStatus, 200);
  assert.equal(r.strikes, 0, "a good answer resets the doubling");
  assert.equal(r.sentCap, 30);
  assert.ok(r.maxIn <= r.max, `at most AVNU_MAX in flight: ${r.maxIn}`);
});

test("every AVNU call outside prices.ts goes through the breaker", () => {
  for (const f of ["aggregator.ts", "swap.ts", "router.ts"]) {
    const s = readFileSync(WEB + "lib/server/starknet/" + f, "utf8");
    assert.match(s, /import \{ avnuFetch \} from "\.\/avnuGate";/, f);
    assert.doesNotMatch(s, /[^u]fetch\(`\$\{AVNU_API\}\/swap/, `${f}: an unguarded AVNU swap call`);
  }
});

test("avnuFetch: a call that waits past AVNU_QUEUE_MAX_MS for a slot gets the local 429 and leaves the line (2026-12-17 bridge plans)", () => {
  const r = run(`
let sent = 0;
globalThis.fetch = async () => { sent++; await new Promise((r) => setTimeout(r, 600)); return new Response("[]", { status: 200 }); };
const G = await import(${JSON.stringify(WEB + "lib/server/starknet/avnuGate.ts")});
const t0 = Date.now();
// 6 slots held for 600 ms; 1 more waits and gets the next slot (well within the limit).
const first = await Promise.all(Array.from({ length: G.AVNU_MAX + 1 }, () => G.avnuFetch("https://x/quotes")));
const fast = { all200: first.every((x) => x.status === 200), ms: Date.now() - t0 };
// Slots held far longer than the queue limit: the extra call is answered 429 after ~AVNU_QUEUE_MAX_MS, not after the holders.
globalThis.fetch = async () => { sent++; await new Promise((r) => setTimeout(r, G.AVNU_QUEUE_MAX_MS + 1500)); return new Response("[]", { status: 200 }); };
const holders = Array.from({ length: G.AVNU_MAX }, () => G.avnuFetch("https://x/quotes"));
const t1 = Date.now();
const late = await G.avnuFetch("https://x/quotes");
const lateMs = Date.now() - t1;
const waitLeft = globalThis.__snAvnu.wait.length;
const held = await Promise.all(holders);
console.log(JSON.stringify({ fast, lateStatus: late.status, lateGate: late.headers.get("x-avnu-gate"), lateMs, waitLeft, held200: held.every((x) => x.status === 200), inflight: globalThis.__snAvnu.inflight, max: G.AVNU_QUEUE_MAX_MS }));`);
  assert.ok(r.fast.all200, "a short wait still gets a slot");
  assert.equal(r.lateStatus, 429);
  assert.equal(r.lateGate, "benched");
  assert.ok(r.lateMs >= r.max - 50 && r.lateMs < r.max + 1000, `answered after the queue limit, not after the holders: ${r.lateMs}`);
  assert.equal(r.waitLeft, 0, "the timed-out waiter left the line");
  assert.ok(r.held200);
  assert.equal(r.inflight, 0, "every slot came back");
});
