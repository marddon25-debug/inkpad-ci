// STARKPad DEX engine, offline: Ekubo tick math against the chain's own quotes (a pinned-block
// fixture), V2 math, path enumeration, and the split search with gas.
//   node --test scripts/starkpad-dex.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const M = await import("../lib/starknet/dex/ekuboMath.ts");
const P = await import("../lib/starknet/dex/pools.ts");
const S = await import("../lib/starknet/dex/search.ts");

const fx = JSON.parse(readFileSync(new URL("./fixtures/dex/ekubo-strk-usdc-005.json", import.meta.url), "utf8"));
const ticks = fx.ticks, nets = fx.nets.map(BigInt);
const state = () => ({ sqrt: BigInt(fx.state.sqrt), liquidity: BigInt(fx.state.liquidity), tick: fx.state.tick, idx: M.indexOfTick(ticks, fx.state.tick), fee: BigInt(fx.key[2]), ticks, nets, complete: false, bandLo: fx.band[0], bandHi: fx.band[1] });

test("Ekubo local quote equals the chain's quote_swap (same block) to within 1e-5 bps", () => {
  let filled = 0;
  for (const q of fx.quotes) {
    const r = M.clSwap(state(), BigInt(q.amountIn), q.token1In);
    const chain = BigInt(q.chainOut);
    // a size that runs past the band that was read is "not filled" (unknown), never a wrong number
    if (!r.full) continue;
    filled++;
    const diff = r.out - chain;
    // never below the chain; above it by a few base units only where the core stops at bitmap word edges
    assert.ok(diff >= 0n, `${q.amountIn}: local ${r.out} < chain ${chain}`);
    assert.ok(diff * 10n ** 9n <= chain, `${q.amountIn}: ${diff} off`);
    if (r.crossings === 0) assert.equal(r.out, chain, `${q.amountIn}: no crossing must be exact`);
  }
  assert.ok(filled >= fx.quotes.length - 1, `${filled} of ${fx.quotes.length} inside the band`);
  // the whole-axis reading of the same map fills the largest size too, and still matches
  const whole = M.clSwap({ ...state(), complete: true }, BigInt(fx.quotes[4].amountIn), true);
  const c = BigInt(fx.quotes[4].chainOut);
  assert.ok(whole.full && whole.out >= c && (whole.out - c) * 10n ** 9n <= c);
});

test("tick math: sqrt ratio at known points", () => {
  assert.equal(M.tickToSqrtRatio(0), 1n << 128n);
  const t = 30910725;
  const exp = Math.exp((t * Math.log1p(1e-6)) / 2) * 2 ** 128;
  assert.ok(Math.abs(Number(M.tickToSqrtRatio(t)) / exp - 1) < 1e-12);
  const inv = M.tickToSqrtRatio(-t) * M.tickToSqrtRatio(t) / (1n << 128n) - (1n << 128n);
  assert.ok((inv < 0n ? -inv : inv) < 1n << 30n, `1/x relative error ${inv}`);
  // the pool's sqrt ratio sits between its tick and the next
  const s = state();
  assert.ok(M.tickToSqrtRatio(s.tick) <= s.sqrt && s.sqrt < M.tickToSqrtRatio(s.tick + 1));
});

test("a swap past the known band is not filled (never priced at zero liquidity)", () => {
  const r = M.clSwap(state(), 10n ** 30n, true);
  assert.equal(r.full, false);
});

test("fees round in the pool's favour", () => {
  const fee = 1n << 120n; // ~0.39%
  assert.equal(M.computeFee(1000n, fee), 4n); // 3.906 up
  assert.equal(M.amountBeforeFee(996n, fee), 1000n);
});

// --- search ----------------------------------------------------------------------------------

const A = "0xa", B = "0xb", H = "0xc";
const v2 = (id, t0, t1) => ({ kind: "v2", id, venue: "jediV1", pair: id, token0: t0, token1: t1, feeBps: 30n });
const E18 = 10n ** 18n;

test("enumerates direct, one-hub and two-hub paths, middle tokens from hubs only", () => {
  const pools = [v2("p1", A, B), v2("p2", A, H), v2("p3", H, B), v2("p4", A, "0xd"), v2("p5", "0xd", B)];
  const paths = P.enumeratePaths(pools, A, B, [H], 3);
  assert.deepEqual(paths.map((p) => p.hops.map((h) => h.pool.id).join(",")).sort(), ["p1", "p2,p3"]);
});

test("two equal pools: the split is about half each and beats either alone", () => {
  const pools = [v2("x", A, B), v2("y", A, B)];
  const world = new Map([["x", { r0: 1000n * E18, r1: 1000n * E18 }], ["y", { r0: 1000n * E18, r1: 1000n * E18 }]]);
  const paths = P.enumeratePaths(pools, A, B, []);
  const s = S.bestSplit(paths, 200n * E18, world, { gasOut: () => 0n });
  assert.equal(s.legs.length, 2);
  const share = Number((s.legs[0].amountIn * 1000n) / (200n * E18));
  assert.ok(share > 480 && share < 520, `share ${share}`);
  const single = S.evaluate(paths, [200n * E18, 0n], world, () => 0n);
  assert.ok(s.out > single.out);
});

test("gas in the objective: a tiny trade uses one path", () => {
  const pools = [v2("x", A, B), v2("y", A, B)];
  const world = new Map([["x", { r0: 1000n * E18, r1: 1000n * E18 }], ["y", { r0: 1000n * E18, r1: 1000n * E18 }]]);
  const paths = P.enumeratePaths(pools, A, B, []);
  const s = S.bestSplit(paths, E18, world, { gasOut: () => E18 / 1000n });
  assert.equal(s.legs.length, 1);
});

test("paths sharing a pool are simulated together, not double counted", () => {
  // A->H in one pool, then H->B in two pools: both paths share the first pool.
  const pools = [v2("ah", A, H), v2("hb1", H, B), v2("hb2", H, B)];
  const world = new Map([["ah", { r0: 100n * E18, r1: 100n * E18 }], ["hb1", { r0: 1000n * E18, r1: 1000n * E18 }], ["hb2", { r0: 1000n * E18, r1: 1000n * E18 }]]);
  const paths = P.enumeratePaths(pools, A, B, [H]);
  const s = S.bestSplit(paths, 50n * E18, world, { gasOut: () => 0n });
  // the shared first pool caps the total near what it alone gives for 50 in
  const first = P.v2Out(50n * E18, 100n * E18, 100n * E18, 30n);
  assert.ok(s.out < first, `${s.out} must stay under ${first}`);
});

test("the split is never worse than the best single path", () => {
  const pools = [v2("x", A, B), v2("y", A, B), v2("ah", A, H), v2("hb", H, B)];
  const world = new Map([["x", { r0: 500n * E18, r1: 510n * E18 }], ["y", { r0: 50n * E18, r1: 49n * E18 }], ["ah", { r0: 300n * E18, r1: 300n * E18 }], ["hb", { r0: 300n * E18, r1: 305n * E18 }]]);
  const paths = P.enumeratePaths(pools, A, B, [H]);
  for (const amt of [1n, 10n, 100n, 400n].map((x) => x * E18)) {
    const s = S.bestSplit(paths, amt, world, { gasOut: () => E18 / 100n });
    for (let i = 0; i < paths.length; i++) {
      const one = S.evaluate(paths, paths.map((_, j) => (j === i ? amt : 0n)), world, () => E18 / 100n);
      if (one) assert.ok(s.net >= one.net, `${amt}: split ${s.net} < path ${i} ${one.net}`);
    }
  }
});

test("gas rate by probe swap: a dust pool with a broken price cannot win", () => {
  // deep pool: 1 A = 2 B; dust pool: "1 A = 1,000,000 B" with almost nothing in it
  const pools = [v2("deep", A, B), v2("dust", A, B)];
  const world = new Map([["deep", { r0: 1_000_000n * E18, r1: 2_000_000n * E18 }], ["dust", { r0: 1n, r1: 1_000_000n }]]);
  const paths = P.enumeratePaths(pools, A, B, []);
  assert.ok(Math.max(...paths.map((p) => P.pathSpot(p, world))) > 1000, "the best SPOT is the broken dust price");
  const r = P.rateBySwap(pools, A, B, 50n * E18, world, []);
  assert.ok(r > 1.99 && r < 2.0, `rate ${r}`);
});
