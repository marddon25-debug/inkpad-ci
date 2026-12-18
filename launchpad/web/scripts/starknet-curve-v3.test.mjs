// Curve pad v3 (cairo/starkpad_curve/src/curve_pad_v3.cairo), offline: the web's curve math replays a
// script of launches at 0 / 0.01 / 0.37 / 0.5 / 1% platform supply, buys, sells (the platform selling
// its cut back, capped at the reserve) and quotes, and must match THE CONTRACT's own numbers exactly.
// The numbers come from the contract itself: scripts/fixtures/starknet-curve-v3-vectors.json, generated
// by cairo/starkpad_curve/tests/test_v3_web_vectors.cairo (snforge, see scripts/gen-starknet-curve-v3-fixture.mjs).
// Also: with no `v3` in curvePad.json the app has no v3 at all (the config gate).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.STARKPAD_CURVE_V3_TEST_JSON;
const M = await import("../lib/starknet/curvePad.ts");
const Q = await import("../lib/starknet/curveQuote.ts");
const ROOT = new URL("..", import.meta.url).pathname;
const FX = JSON.parse(fs.readFileSync(ROOT + "scripts/fixtures/starknet-curve-v3-vectors.json", "utf8"));
const hex = (dec) => "0x" + BigInt(dec).toString(16);
const B = (x) => BigInt(x);

test("fixture: generated from the contract, five launches, every step kind present", () => {
  assert.match(FX.source, /test_v3_web_vectors\.cairo/);
  assert.deepEqual(FX.launches.map((l) => l.bps), [50, 0, 100, 37, 1]);
  const kinds = new Set(FX.launches.flatMap((l) => l.steps.map((s) => s.k)));
  for (const k of ["qbuy", "buy", "qsell", "sell", "curve"]) assert.ok(kinds.has(k), k);
  // the contract's own read-backs: the cut was PAID in the launch tx, the pad's config says the same split
  for (const l of FX.launches) {
    assert.equal(l.paid, l.split[0]);
    assert.equal(l.platformBal, l.split[0]);
    assert.deepEqual(l.cfg, l.split.slice(1));
  }
});

test("supplySplit = curve_pad_v3.cairo supply_split for every launch's rate, and sums to the supply", () => {
  for (const l of FX.launches) {
    const s = M.supplySplit(l.bps);
    assert.deepEqual([s.cut, s.virtualToken, s.curve, s.pool].map(String), l.split, `bps ${l.bps}`);
  }
  for (let bps = 0; bps <= M.MAX_PLATFORM_SUPPLY_BPS; bps++) {
    const s = M.supplySplit(bps);
    assert.equal(s.cut + s.curve + s.pool, M.TOTAL_SUPPLY, `bps ${bps}`);
  }
  // 0 bps = v1/v2's constants exactly; 0.5% = the contract's published constants
  const z = M.supplySplit(0);
  assert.equal(z.virtualToken, M.INITIAL_VIRTUAL_TOKEN_RESERVES);
  assert.equal(z.curve, M.INITIAL_REAL_TOKEN_RESERVES);
  assert.equal(z.pool, M.MIGRATION_TOKEN_RESERVE);
  const h = M.supplySplit(M.DEFAULT_PLATFORM_SUPPLY_BPS);
  assert.deepEqual([h.cut, h.virtualToken, h.curve, h.pool], [5_000_000_000_000n, 1_067_635_000_000_000n, 789_134_500_000_000n, 205_865_500_000_000n]);
  assert.throws(() => M.supplySplit(-1));
  assert.throws(() => M.supplySplit(0.5));
});

test("every quote, buy, sell and curve state matches the contract exactly (curvePad.ts and curveQuote.ts)", () => {
  let checked = 0;
  for (const l of FX.launches) {
    const vq0 = B(l.vq0);
    let st = M.initialCurve(vq0, l.bps);
    const qs = () => ({ virtualQuoteReserves: st.virtualQuoteReserves, virtualTokenReserves: st.virtualTokenReserves, realQuoteReserves: st.realQuoteReserves, realTokenReserves: st.realTokenReserves, complete: st.complete, migrated: st.migrated, protocolFeeBps: l.protocol, creatorFeeBps: l.creator, launchFeeBps: l.snipeBps, launchFeeWindow: l.snipeWindow, createdAt: l.t0, launcher: hex(l.launcher) });
    const at = `bps ${l.bps}`;
    for (const s of l.steps) {
      if (s.k === "curve") {
        assert.deepEqual([st.virtualQuoteReserves, st.virtualTokenReserves, st.realQuoteReserves, st.realTokenReserves].map(String), [s.vq, s.vt, s.rq, s.rt], `${at}: curve`);
        assert.equal(st.complete, s.complete);
      } else if (s.k === "qbuy" || s.k === "buy") {
        const want = [s.tokens, s.cost, s.pf, s.cf, s.prem, s.total];
        // the trade panel's local quote (curveQuote.ts), the buyer's premium from the chain's clock
        const q = Q.quoteBuyExactIn(Q.stateFromWire(Object.fromEntries(Object.entries(qs()).map(([k, v]) => [k, typeof v === "bigint" ? String(v) : v]))), B(s.in), s.now, hex(s.who));
        assert.deepEqual([q.tokens, q.curveCost, q.protocolFee, q.creatorFee, q.premiumFee, q.total].map(String), want, `${at}: ${s.k} ${s.in} (curveQuote)`);
        // the server's projection (curvePad.ts), the premium as the pad computes it
        const prem = Q.premiumFor(qs(), s.now, hex(s.who));
        const b = M.buyExactInBreakdown(st, B(s.in), { protocolBps: l.protocol, creatorBps: l.creator, premiumBps: prem });
        assert.deepEqual([b.tokens, b.curveCost, b.protocolFee, b.creatorFee, b.premiumFee, b.total].map(String), want, `${at}: ${s.k} ${s.in} (curvePad)`);
        if (s.k === "buy") st = M.afterBuy(st, b);
      } else if (s.k === "qsell" || s.k === "sell") {
        const want = [s.in, s.gross, s.pf, s.cf, s.net];
        const q = Q.quoteSell(qs(), B(s.in));
        assert.deepEqual([q.tokens, q.gross, q.protocolFee, q.creatorFee, q.net].map(String), want, `${at}: ${s.k} ${s.in} (curveQuote)`);
        const b = M.sellBreakdown(st, B(s.in), { protocolBps: l.protocol, creatorBps: l.creator });
        assert.deepEqual([b.tokens, b.gross, b.protocolFee, b.creatorFee, b.net].map(String), want, `${at}: ${s.k} ${s.in} (curvePad)`);
        if (s.k === "sell") st = M.afterSell(st, b);
      } else assert.fail(`unknown step ${s.k}`);
      checked++;
    }
  }
  assert.ok(checked >= 100, `checked ${checked}`);
});

test("the platform's cut is sold back capped at the reserve, and it reopens the curve beyond its allocation", () => {
  const l = FX.launches[0];
  const cutSell = l.steps.find((s) => s.k === "sell" && BigInt(s.in) === BigInt(l.split[0]));
  assert.ok(cutSell && BigInt(cutSell.net) > 0n);
  // only C still holds: everything else, the cut included, is back on the curve (C's tokens are the only gap)
  const last = l.steps.filter((s) => s.k === "curve").at(-1);
  const cHeld = l.steps.filter((s) => s.k === "buy" && s.who === String(0xc3)).reduce((a, s) => a + B(s.tokens), 0n);
  assert.equal(B(last.rt), B(l.split[2]) + B(l.split[0]) - cHeld);
  // more than the curve's allocation can be on the curve: progress clamps at 0, never negative
  assert.equal(M.progress({ realTokenReserves: B(l.split[2]) + 1n }, l.bps), 0);
  assert.equal(M.progress({ realTokenReserves: 0n }, l.bps), 1);
  assert.equal(M.progress({ realTokenReserves: B(l.split[2]) / 2n }, l.bps), 0.5);
});

test("per-launch caps: the raise to graduate does not depend on the cut; the opening cap does", () => {
  for (const l of FX.launches) {
    const vq = B(l.vq0);
    assert.equal(M.graduationRaise(vq, l.bps), M.graduationRaise(vq, 0), `bps ${l.bps}`);
    const c = M.capsFor(vq, l.bps), c0 = M.capsFor(vq);
    if (l.bps > 0) assert.ok(c.openQuote > c0.openQuote);
    // the pool opens at the curve's last price (pump.fun continuity), at every rate
    const s = M.supplySplit(l.bps), raise = M.graduationRaise(vq, l.bps);
    const last = Number(vq + raise) / Number(s.virtualToken - s.curve), pool = Number(raise) / Number(s.pool);
    assert.ok(Math.abs(last / pool - 1) < 1e-3, `bps ${l.bps}`);
  }
  // the default curve at 0.5%: same ~138,842 STRK raise as v1
  assert.ok(Math.abs(M.capsFor(BigInt(M.CURVE.defaultVirtualQuote), 50).raiseQuote - 138_842) < 1);
});

test("set_platform_supply_bps calldata: one felt, on the pad given", () => {
  const c = M.setPlatformSupplyBpsCall("0x7d91", 37);
  assert.equal(c.entry_point, "set_platform_supply_bps");
  assert.deepEqual(c.calldata, ["0x25"]);
});

test("config gate: no `v3` in curvePad.json = no v3 in the app (launches keep going where they go today)", () => {
  const j = JSON.parse(fs.readFileSync(ROOT + "lib/starknet/curvePad.json", "utf8"));
  if (!j.v3?.pad) assert.equal(M.CURVE_V3, null);
  else {
    assert.ok(M.CURVE_V3 && BigInt(M.CURVE_V3.pad) === BigInt(j.v3.pad));
    assert.ok(M.CURVE_V3.platformSupplyBps >= 0 && M.CURVE_V3.platformSupplyBps <= M.MAX_PLATFORM_SUPPLY_BPS);
  }
  // deploy-curve.mjs writes exactly the keys CURVE_V3 reads
  const src = fs.readFileSync(ROOT + "cairo/scripts/deploy-curve.mjs", "utf8");
  for (const k of ["pad", "padClass", "tokenClass", "deployBlock", "protocolFeeBps", "protocolFeeMinBps", "protocolFeeMaxBps", "lpBaseFee", "tickSpacing", "platformSupplyBps"]) assert.match(src, new RegExp(`const v3 = \\{[^}]*\\b${k}\\b`), k);
});

test("review regression: the launch form prices every cap on the v3 launch's own curve (no v1-only capsFor / initialCurve)", () => {
  const src = fs.readFileSync(ROOT + "components/starknet/curve/CurveLaunch.tsx", "utf8");
  const calls = [...src.matchAll(/\b(capsFor|initialCurve)\(([^()]*)\)/g)];
  assert.ok(calls.length >= 5);
  for (const [all, , args] of calls) assert.match(args, /,\s*supplyBps\s*$/, all);
  assert.doesNotMatch(src, /INITIAL_REAL_TOKEN_RESERVES|Pad/);
});
