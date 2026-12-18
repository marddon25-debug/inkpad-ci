// The DLMM curve derivation.
//
// scripts/dlmm-curve-fork.mjs is the real proof - it runs the DEPLOYED contract on an Arc
// fork and compares the minted supply and implied FDV. That needs a fork, so it is not in the
// unit suite. These are the properties that must hold without one, plus the transcription
// check: baseInSegment/quoteInSegment here must still match HoodCurve.sol.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
// hoodpool is a SIBLING of launchpad, not inside it, so this walks up to the workspace root.
const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { deriveCurve, isqrt, baseInSegment, quoteInSegment, CurveError, Q64, MIN_SQRT_PRICE, MAX_SQRT_PRICE } =
  await import("../lib/client/dlmmCurve.ts");

const base = { supplyUnits: 1_000_000_000n, quoteDecimals: 6, baseDecimals: 18, graduateAtMultiple: 10n };

test("isqrt is exact on squares and floors between them", () => {
  for (const n of [0n, 1n, 4n, 9n, 1n << 64n, (1n << 64n) ** 2n]) assert.equal(isqrt(n * n), n);
  assert.equal(isqrt(8n), 2n);
  assert.equal(isqrt(99n), 9n);
});

test("the minted supply never EXCEEDS what was asked for", () => {
  // Rounding direction is the whole point: over-minting silently dilutes the creator, while a
  // few wei short is invisible. Checked across four orders of magnitude.
  for (const openMcapUnits of [100n, 5_000n, 250_000n, 10_000_000n]) {
    const out = deriveCurve({ ...base, openMcapUnits });
    const asked = base.supplyUnits * 10n ** 18n;
    assert.ok(out.baseSupplyRaw <= asked, `${openMcapUnits}: minted ${out.baseSupplyRaw} > asked ${asked}`);
    // ...and it must not be short by anything a person would notice.
    const shortfall = Number(asked - out.baseSupplyRaw) / Number(asked);
    assert.ok(shortfall < 1e-15, `${openMcapUnits}: short by ${shortfall}`);
  }
});

test("the opening cap the curve produces is the one that was requested", () => {
  for (const openMcapUnits of [100n, 5_000n, 250_000n, 10_000_000n]) {
    const out = deriveCurve({ ...base, openMcapUnits });
    const fdvRaw = (out.sqrtStartPrice * out.sqrtStartPrice * out.baseSupplyRaw) / (Q64 * Q64);
    const fdv = Number(fdvRaw) / 1e6;
    const drift = Math.abs(fdv - Number(openMcapUnits)) / Number(openMcapUnits);
    assert.ok(drift < 0.0001, `asked $${openMcapUnits}, curve opens at $${fdv} (${drift * 100}% off)`);
  }
});

test("the migration threshold is strictly inside capacity", () => {
  // `> capacity` reverts ThresholdUnreachable, and `== capacity` leaves no room for the
  // contract's rounding to land a wei above ours - a revert the creator cannot diagnose.
  for (const openMcapUnits of [100n, 5_000n, 10_000_000n]) {
    const out = deriveCurve({ ...base, openMcapUnits });
    assert.ok(out.migrationQuoteThreshold > 0n);
    assert.ok(out.migrationQuoteThreshold < out.capacityQuoteRaw);
  }
});

test("sqrt prices stay inside the contract's bounds, and rise", () => {
  for (const openMcapUnits of [100n, 10_000_000n]) {
    const out = deriveCurve({ ...base, openMcapUnits });
    assert.ok(out.sqrtStartPrice >= MIN_SQRT_PRICE, "start below MIN_SQRT_PRICE");
    assert.ok(out.sqrtStartPrice < MAX_SQRT_PRICE, "start above MAX_SQRT_PRICE");
    assert.ok(out.segments[0].sqrtPriceUpper > out.sqrtStartPrice, "prices must increase");
    assert.ok(out.segments[0].sqrtPriceUpper <= MAX_SQRT_PRICE);
    assert.ok(out.segments[0].liquidity > 0n, "zero liquidity is rejected by HoodCurve.validate");
  }
});

test("a higher multiple raises the graduation price and the quote capacity", () => {
  const a = deriveCurve({ ...base, openMcapUnits: 5_000n, graduateAtMultiple: 2n });
  const b = deriveCurve({ ...base, openMcapUnits: 5_000n, graduateAtMultiple: 50n });
  assert.ok(b.segments[0].sqrtPriceUpper > a.segments[0].sqrtPriceUpper);
  assert.ok(b.capacityQuoteRaw > a.capacityQuoteRaw);
  // Both still open at the same price - the multiple moves the END of the curve, not the start.
  assert.equal(a.sqrtStartPrice, b.sqrtStartPrice);
});

test("bad input is refused with a CurveError, not a silent bad curve", () => {
  for (const bad of [
    { openMcapUnits: 0n },
    { openMcapUnits: -1n },
    { supplyUnits: 0n },
    { graduateAtMultiple: 1n },
    { graduateAtMultiple: 0n },
    { baseDecimals: 19 },
  ]) {
    assert.throws(() => deriveCurve({ ...base, openMcapUnits: 5_000n, ...bad }), CurveError, JSON.stringify(Object.keys(bad)));
  }
});

// hoodpool can be archived off this machine (2026-10-28: moved to the SSD); then this check is
// reported as SKIPPED, not passed.
const hoodCurve = path.join(workspace, "hoodpool/contracts/src/launchpad/HoodCurve.sol");
test("the segment primitives still match HoodCurve.sol", { skip: existsSync(hoodCurve) ? false : `not on disk: ${hoodCurve}` }, () => {
  const sol = readFileSync(hoodCurve, "utf8");
  // quote = L * (sqrtPu - sqrtPl) / Q64, rounding UP
  assert.match(sol, /liquidity\.mulDivRoundUp\(sqrtPu - sqrtPl, Q64\)/, "quoteInSegment changed");
  // base = L * Q64 * (sqrtPu - sqrtPl) / (sqrtPu * sqrtPl), staged, rounding DOWN
  assert.match(sol, /liquidity\.mulDivRoundDown\(sqrtPu - sqrtPl, sqrtPu\)/, "baseInSegment stage 1 changed");
  assert.match(sol, /numerator\.mulDivRoundDown\(Q64, sqrtPl\)/, "baseInSegment stage 2 changed");
  assert.match(sol, /Q64 = 1 << 64/, "the Q64.64 scale changed");
  // and the bounds this file mirrors
  assert.match(sol, new RegExp(`MIN_SQRT_PRICE = ${MIN_SQRT_PRICE.toString().replace(/\B(?=(\d{3})+(?!\d))/g, "_")}`), "MIN_SQRT_PRICE drifted");
});

test("the transcribed primitives agree with a direct computation", () => {
  const L = 10n ** 30n, lo = 2n ** 64n, hi = 3n * 2n ** 64n;
  assert.equal(quoteInSegment(lo, hi, L), (L * (hi - lo)) / Q64); // exact here, no rounding
  assert.equal(baseInSegment(lo, hi, L), ((L * (hi - lo)) / hi * Q64) / lo);
  assert.equal(quoteInSegment(hi, lo, L), 0n, "backwards segment must be zero, not negative");
  assert.equal(baseInSegment(hi, lo, L), 0n);
});
