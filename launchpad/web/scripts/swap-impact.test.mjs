// PRICE IMPACT, PINNED TO THE CONTRACT.
//
// `impactBpsOf` in lib/client/arcSwap.ts reimplements arithmetic that also exists in
// CappedSwapRouter.sol, and the two have to agree to the basis point. They are not agreeing
// by construction - they are two independent pieces of code - so the disagreement mode is
// specific and nasty: the page tells someone a trade fits, they sign, and the router reverts.
// They paid nothing but they learned nothing either, and the UI looks broken.
//
// So this does two things. It checks the ARITHMETIC against hand-computed values, and it
// reads CappedSwapRouter.sol and checks the FORMULA is still the one being mirrored - which
// is the half that catches a contract change nobody propagated.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { impactBpsOf } = await import("../lib/client/arcSwap.ts");

const Q96 = 1n << 96n;
/** The contract's own arithmetic, transcribed from the Solidity rather than from the TS. */
const solidity = (swapIn, amountOut, priceX96) => {
  const ideal = (swapIn * priceX96) / Q96;
  if (ideal <= amountOut) return 0;
  return Number(((ideal - amountOut) * 10000n) / ideal);
};

test("a trade that returns exactly the spot price has zero impact", () => {
  const spot = 2n * Q96; // 2 tokenOut per tokenIn
  assert.equal(impactBpsOf(1000n, 2000n, spot), 0);
});

test("a trade that returns MORE than spot reports 0, not a negative number", () => {
  // The pool can pay above the pre-trade spot when the fee tier and tick alignment favour the
  // direction. The contract clamps at 0 (`ideal <= amountOut ? 0`); an unsigned subtraction
  // would underflow to an enormous "impact" and refuse a trade that is strictly good.
  const spot = 2n * Q96;
  assert.equal(impactBpsOf(1000n, 2500n, spot), 0);
});

test("known impacts come out to the basis point", () => {
  const spot = 2n * Q96;
  assert.equal(impactBpsOf(1000n, 1900n, spot), 500); // 5.00%, exactly the cap
  assert.equal(impactBpsOf(1000n, 1980n, spot), 100); // 1.00%
  assert.equal(impactBpsOf(1000n, 1000n, spot), 5000); // 50.00%
});

test("it agrees with the Solidity across a spread of random inputs", () => {
  // Deterministic LCG, so a failure is reproducible.
  let seed = 0x5eed;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return BigInt(seed % n) + 1n; };
  for (let i = 0; i < 400; i++) {
    const swapIn = rnd(10 ** 9);
    const spot = (rnd(10 ** 6) * Q96) / 1000n;
    const out = rnd(10 ** 9);
    assert.equal(impactBpsOf(swapIn, out, spot), solidity(swapIn, out, spot), `swapIn=${swapIn} out=${out} spot=${spot}`);
  }
});

test("an unknown impact is null, never 0", () => {
  // The whole point. A missing spot price means "we could not measure this", and a UI that
  // renders that as 0.00% is telling someone a large trade is free.
  assert.equal(impactBpsOf(1000n, 900n, null), null);
  assert.equal(impactBpsOf(1000n, 900n, 0n), null);
  assert.equal(impactBpsOf(0n, 900n, 2n * Q96), null);
});

test("the mirrored formula is still the contract's formula", () => {
  const sol = readFileSync(path.join(repo, "contracts/src/CappedSwapRouter.sol"), "utf8");
  // ideal = mulDiv(swapIn, priceX96, Q96)
  assert.match(sol, /ideal\s*=\s*Math\.mulDiv\(\s*swapIn\s*,\s*priceX96\s*,\s*Q96\s*\)/,
    "the contract no longer prices the ideal as swapIn * priceX96 / Q96");
  // impactBps = ideal <= amountOut ? 0 : ((ideal - amountOut) * 10000) / ideal
  assert.match(sol, /ideal\s*<=\s*amountOut\s*\?\s*0\s*:\s*\(\(ideal\s*-\s*amountOut\)\s*\*\s*10000\)\s*\/\s*ideal/,
    "the contract's impact formula changed - impactBpsOf must follow");
  // And it must still be measured against what LANDED, not against the quote.
  assert.match(sol, /balanceOf\(to\)/, "the contract stopped measuring the recipient's balance delta");
});
