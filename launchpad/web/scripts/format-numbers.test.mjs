// The one shared number formatter (lib/format.ts): units, rounding direction, unknowns.
import test from "node:test";
import assert from "node:assert/strict";

const f = await import("../lib/format.ts");

test("token amounts round DOWN and pick decimals by size", () => {
  assert.equal(f.fmtAmount(1999.991317148602499684), "1,999.99");
  assert.equal(f.fmtAmount(1.23456789), "1.2345");
  assert.equal(f.fmtAmount(0.29), "0.29"); // 0.28999999999999998 must not floor to 0.28
  assert.equal(f.fmtAmount(0.0123499), "0.01234");
  assert.equal(f.fmtAmount(0.000004213), "0.0₅4213");
  assert.equal(f.fmtAmount(12345678, "SOL"), "12.34M SOL");
  assert.equal(f.fmtAmount(0, "USDC"), "0 USDC");
});

test("unknown is a dash, never 0", () => {
  for (const fn of ["fmtAmount", "fmtUsd", "fmtUsdCompact", "fmtCompact", "fmtPct", "fmtPrice", "fmtBase"]) {
    assert.equal(f[fn](undefined), f.DASH, fn);
    assert.equal(f[fn](NaN), f.DASH, fn);
  }
  assert.equal(f.fmtUsd(0), "$0.00");
  assert.equal(f.fmtDate(undefined), f.DASH);
});

test("prices, magnitudes and percentages", () => {
  assert.equal(f.fmtUsd(0.000000109), "$0.0₆109");
  assert.equal(f.fmtUsd(1234.5), "$1,234.50");
  assert.equal(f.fmtUsdCompact(1_250_000), "$1.3M");
  assert.equal(f.fmtUsdCompact(-1234), "-$1.2K");
  assert.equal(f.fmtPct(5.912, { sign: true }), "+5.91%");
  assert.equal(f.fmtPct(-12.34), "-12.3%");
  assert.equal(f.fmtPct(0.001), "<0.01%");
  assert.equal(f.fmtBps(50), "0.5%");
  assert.equal(f.fmtDuration(12000), "3h 20m");
});

test("Max fills: exact bigint in, truncated plain decimal out (never above the balance)", () => {
  assert.equal(f.unitsToInput(1999991317148602499684n, 18), "1999.9913");
  assert.equal(f.unitsToInput(12345n, 18), "0.000000000000012345");
  assert.equal(f.unitsToInput(1234567891234n, 6), "1234567.8");
  assert.equal(f.unitsToInput(0n, 18), "0");
  // 2,000 random 18-dec balances: the field, parsed back, is never more than the balance
  for (let i = 0; i < 2000; i++) {
    const wei = BigInt(Math.floor(Math.random() * 1e15)) * 10n ** BigInt(Math.floor(Math.random() * 8)) + BigInt(i);
    const s = f.unitsToInput(wei, 18);
    const [a, b = ""] = s.split(".");
    const back = BigInt(a) * 10n ** 18n + BigInt((b + "0".repeat(18)).slice(0, 18));
    assert.ok(back <= wei, `${s} > ${wei}`);
    assert.ok(!/e/i.test(s));
  }
});
