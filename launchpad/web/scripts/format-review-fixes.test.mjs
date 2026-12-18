// lib/format.ts (the one formatter): the 2026-12-10 review's reproduced bugs, kept as regression tests.
//   5   fmtAmount's tiny branch floored a float that came out as 999.999...: 1e-6 read "0.0₅999" (10x too high once read
//       back as 0.00000999), 2e-7 read "0.0₆1999". The digits now come from toExponential(12) (float noise removed),
//       sliced to 4 (still rounded DOWN: never above the balance).
//   15  every tier cut-over compares the ROUNDED value: no "1000.00K", "$1000M", "$100.00"; negative dust is ">-0.001",
//       not "-0"; a price just under 0.001 reads "0.001"; subscript digits drop trailing zeros (2.1e-9 -> 0.0₈21).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/format.ts");

const SUB = "₀₁₂₃₄₅₆₇₈₉";
/** "0.0₅999 T" -> 0.00000999 (what a reader takes the string to mean) */
function readBack(s) {
  s = s.replace(/^\$/, "").replace(/,/g, "").split(" ")[0];
  const m = /^0\.0([₀-₉]+)(\d+)$/.exec(s);
  if (m) { const z = Number([...m[1]].map((c) => SUB.indexOf(c)).join("")); return Number("0." + "0".repeat(z) + m[2]); }
  return Number(s);
}

test("5 fmtAmount tiny amounts: exact powers of ten and round amounts keep their digits", () => {
  assert.equal(F.fmtAmount(1e-6), "0.0₅1");
  assert.equal(F.fmtAmount(1e-7), "0.0₆1");
  assert.equal(F.fmtAmount(1e-12), "0.0₁₁1");
  assert.equal(F.fmtAmount(2e-7), "0.0₆2");
  assert.equal(F.fmtAmount(3e-21), "0.0₂₀3");
  assert.equal(F.fmtAmount(0.000004213), "0.0₅4213");
  assert.equal(F.fmtAmount(2e-7, "T"), "0.0₆2 T");
  // the base-unit path every balance takes: 1 unit of a 6-decimal token, 1e12 wei of an 18-decimal one
  assert.equal(F.fmtWei(1n, 6, "T"), "0.0₅1 T");
  assert.equal(F.fmtWei(10n ** 12n, 18, "T"), "0.0₅1 T");
  assert.equal(F.fmtWei(-1n, 6, "T"), "-0.0₅1 T");
  // still rounded DOWN past 4 significant digits
  assert.equal(F.fmtAmount(1.23456e-6), "0.0₅1234");
  assert.equal(F.fmtAmount(9.99999e-6), "0.0₅9999");
  assert.equal(F.fmtAmount(5.6789e-9), "0.0₈5678");
});

test("5 fmtAmount tiny amounts: ~42k four-digit amounts in 1e-18..1e-5 read back as themselves, never above", () => {
  let n = 0;
  for (let e = -18; e <= -5; e++) for (let k = 1000; k <= 9999; k += 3) {
    const x = Number(`${(k / 1000).toFixed(3)}e${e}`);
    const s = F.fmtAmount(x), r = readBack(s);
    n++;
    if (!(r <= x * (1 + 1e-12) && r >= x * (1 - 1e-12))) assert.fail(`${x} -> ${s} (reads ${r})`);
  }
  assert.equal(n, 14 * 3000);
});

test("15 fmtCompact: the rounded value decides the unit (999,999 is 1.00M, not 1000.00K)", () => {
  assert.equal(F.fmtCompact(999_999), "1.00M");
  assert.equal(F.fmtCompact(999_996), "1.00M");
  assert.equal(F.fmtCompact(999_994), "999.99K");
  assert.equal(F.fmtCompact(999_999_999), "1.00B");
  assert.equal(F.fmtCompact(999_999_999_999), "1.00T");
  assert.equal(F.fmtCompact(999.996), "1.00K");
  assert.equal(F.fmtCompact(999.99), "999.99");
  assert.equal(F.fmtCompact(1e15), "1.00Q");
  assert.equal(F.fmtCompact(2.5e12), "2.50T");
  assert.equal(F.fmtCompact(-999_999), "-1.00M");
  for (let x = 900; x < 1e13; x *= 1.0007) assert.doesNotMatch(F.fmtCompact(x), /^1,?000(\.\d+)?[KMBT]?$/, String(x));
});

test("15 fmtUsdCompact: $999.96M is $1B, $99.996 is $100, $999.6 is $1K", () => {
  assert.equal(F.fmtUsdCompact(999_960_000), "$1B");
  assert.equal(F.fmtUsdCompact(999_940_000), "$999.9M");
  assert.equal(F.fmtUsdCompact(999_960), "$1M");
  assert.equal(F.fmtUsdCompact(99.996), "$100");
  assert.equal(F.fmtUsdCompact(99.99), "$99.99");
  assert.equal(F.fmtUsdCompact(999.6), "$1K");
  assert.equal(F.fmtUsdCompact(999.4), "$999");
  assert.equal(F.fmtUsdCompact(1_250_000), "$1.3M");
  assert.equal(F.fmtUsdCompact(-1234), "-$1.2K");
  for (let x = 50; x < 1e12; x *= 1.0007) {
    const s = F.fmtUsdCompact(x);
    assert.doesNotMatch(s, /^\$1000(\.0)?[KMB]?$|^\$100\.00$/, `${x} -> ${s}`);
  }
});

test("15 fmtBase: negative dust reads >-0.001 (never \"-0\")", () => {
  assert.equal(F.fmtBase(-0.0001, "STRK"), ">-0.001 STRK");
  assert.equal(F.fmtBase(-0.0004, "STRK"), ">-0.001 STRK");
  assert.equal(F.fmtBase(0.0001, "STRK"), "<0.001 STRK");
  assert.equal(F.fmtBase(-0.5, "STRK"), "-0.5 STRK");
  assert.equal(F.fmtBase(0, "STRK"), "0 STRK");
  for (let x = -0.00099; x < 0; x += 0.00001) assert.doesNotMatch(F.fmtBase(x, "ETH"), /^-0 /, String(x));
});

test("15 fmtPrice: just under 0.001 reads 0.001; subscript digits drop trailing zeros (the doc's own 0.0₈21)", () => {
  assert.equal(F.fmtPrice(0.001), "0.001");
  assert.equal(F.fmtPrice(0.00099999), "0.001");
  assert.equal(F.fmtPrice(0.00099996), "0.001");
  assert.equal(F.fmtPrice(0.0000000021), "0.0₈21");
  assert.equal(F.fmtPrice(9.996e-7), "0.0₅1", "still carries into the exponent (never 0.0₆1000)");
  assert.equal(F.fmtPrice(1.2e-7), "0.0₆12");
  assert.equal(F.fmtPrice(1.23e-7), "0.0₆123");
  assert.equal(F.fmtPrice(-2.1e-9), "-0.0₈21");
  assert.equal(F.fmtUsd(0.000000109), "$0.0₆109");
  assert.equal(F.fmtUsd(1e-7), "$0.0₆1");
  for (let x = 1e-15; x < 0.001; x *= 1.003) {
    const s = F.fmtPrice(x);
    assert.doesNotMatch(s, /[₀-₉]\d*0$/, `${x} -> ${s}`);
    assert.ok(Math.abs(readBack(s) / x - 1) < 0.006, `${x} -> ${s}`);
  }
});
