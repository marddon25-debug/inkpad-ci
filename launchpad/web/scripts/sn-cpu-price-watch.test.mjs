// Server CPU (2026-12-14, after the RPC lane fix): quotes still timed out at 8 s with the RPC lane idle while next-server
// held 50-90% of a core. Measured on the live store: 64 Starknet streams ran a full page recompute within 30 s, 24 of
// them "hot" only because the board's price stream had marked them viewed (2 s cadence). Pinned:
// - a price-stream watch keeps a token followed but never hot (60 s cadence; a trading pool is still kicked by the swap
//   watch); a real page view (watch()) still makes it hot;
// - the event loop's lag is measured (perf_hooks histogram) and reported by tape-health with the recompute rate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe, env = {}) => JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://rpc.test/", SN_SWAP_WATCH: "off", ...env } }).trim().split("\n").at(-1));
const M = (f) => JSON.stringify(WEB + f);

test("a price-stream watch makes a token warm (followed), never hot; a page view still makes it hot", () => {
  const dir = mkdtempSync(join(tmpdir(), "sn-cpu-"));
  const r = run(`
const I = await import(${M("lib/server/tradeIndexer.ts")});
const S = await import(${M("lib/server/tradeStore.ts")});
const tok = "0x" + "1".padStart(63, "0") + "a";
I.snWatchPrices([tok]);
const st = S.allStreams().find((x) => x.kind === "term" && x.chain === "starknet");
const now = Date.now();
const afterWatch = { has: !!st, hot: st ? I.snIsHotForTests(st, now) : null, warmAgeS: st ? Math.round((now - st.viewed) / 1000) : null };
// an older view is raised to warm; a newer (real) view is never lowered
st.viewed = 0; I.snPriceView(st, now); const raised = Math.round((now - st.viewed) / 1000);
I.watch("term", "starknet", st.token, { terminal: true });
const afterView = I.snIsHotForTests(st, Date.now());
I.snPriceView(st, Date.now()); const keptHot = I.snIsHotForTests(st, Date.now());
console.log(JSON.stringify({ afterWatch, raised, afterView, keptHot }));
process.exit(0);`, { TRADE_STORE_PATH: join(dir, "t.sqlite") });
  assert.equal(r.afterWatch.has, true, "the watch creates the stream (followed)");
  assert.equal(r.afterWatch.hot, false, "a price watch is not a view: no 2 s recompute");
  assert.ok(r.afterWatch.warmAgeS >= 90 && r.afterWatch.warmAgeS < 120, `viewed as warm, 90 s ago: ${r.afterWatch.warmAgeS}`);
  assert.ok(r.raised >= 90 && r.raised < 120);
  assert.equal(r.afterView, true, "a real page view is hot");
  assert.equal(r.keptHot, true, "a price watch never lowers a real view");
});

test("indexer wiring: the price watch uses snPriceView (no viewed: true), runs are counted, the loop monitor starts", () => {
  const src = readFileSync(WEB + "lib/server/tradeIndexer.ts", "utf8");
  const fn = src.slice(src.indexOf("export function snWatchPrices"), src.indexOf("export function snPriceView"));
  assert.doesNotMatch(fn, /viewed: true/);
  assert.match(fn, /snPriceView\(st, now\)/);
  assert.match(src, /if \(st\.chain === "starknet"\) snRunMark\(now\);\n  const d = await snapshot\(st\);/);
  assert.match(src, /startLoopLag\(\);/);
  const rt = readFileSync(WEB + "app/api/starknet/tape-health/route.ts", "utf8");
  assert.match(rt, /loop: loopLag\(\), termRuns60s: snTermRuns60s\(\)/);
});

test("loop lag: a blocked event loop shows in the window's max and p99, and in its utilization", () => {
  const r = run(`
const L = await import(${M("lib/server/loopLag.ts")});
const before = L.loopLag();
const e = L.lagOf({ percentile: () => NaN, max: 0, mean: NaN }, 0.5, 30_000);
// a 250 ms block, then the window closes
L.startLoopLag();
await new Promise((ok) => setTimeout(ok, 60));
const t0 = Date.now(); while (Date.now() - t0 < 250) {}
await new Promise((ok) => setTimeout(ok, 60));
const g = globalThis.__snLoopLag;
const nowMax = L.loopLag(); // still the first window: null
// close the window by hand (the 30 s timer's job)
const { performance } = await import("node:perf_hooks");
const elu = performance.eventLoopUtilization(g.elu);
const w = L.lagOf(g.h, elu.utilization, Date.now() - g.at);
console.log(JSON.stringify({ before, e, nowMax, w }));
process.exit(0);`);
  assert.equal(r.before, null, "no figure before the first whole window");
  assert.deepEqual(r.e, { p50Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0, nowMaxMs: 0, elu: 0.5, windowS: 30 });
  assert.equal(r.nowMax, null);
  assert.ok(r.w.maxMs >= 200, `the 250 ms block shows: ${r.w.maxMs}`);
  assert.ok(r.w.elu > 0.4, `busy share: ${r.w.elu}`);
});
