// The Elysium token page's trade box (components/elysium/ElysiumMarket.tsx ElysiumSwap): amount box, percent / Max,
// gas headroom, the pool-fee label and plain-words errors. Numbers from the 2026-11-07 fork run (anvil on boxa.club).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { cleanAmountInput, amountUnits, partOf, amountProblem, poolFeeLabel, explainElysiumTradeError, GAS_KEEP_WEI } = await import("../lib/elysium/tradeBox.ts");
const { unitsToInput } = await import("../lib/format.ts");

test("the amount box keeps one dot and at most the token's decimals (no parseUnits round-up past the balance)", () => {
  assert.equal(cleanAmountInput("1.2.3", 18), "1.23");
  assert.equal(cleanAmountInput("0,5", 18), "0.5");
  assert.equal(cleanAmountInput(".5", 18), "0.5");
  assert.equal(cleanAmountInput("abc12x", 18), "12");
  assert.equal(cleanAmountInput("1.1234567", 6), "1.123456");
  // a pasted balance with one digit too many: parseUnits would round the 19th digit UP to 1 wei over the balance
  const bal = 1999991317148602499684n;
  assert.ok(amountUnits("1999.9913171486024996845", 18) <= bal);
  assert.equal(amountUnits("", 18), 0n);
  assert.equal(amountUnits("0", 18), 0n);
});

test("sell Max is the whole balance to the wei, never a float or the rounded box text", () => {
  // about what 0.5 HYPE buys of ELYSPAD (fork: 7,588,519.2)
  const bal = 7588519236421517089137451n;
  assert.equal(partOf(bal, 100n, false), bal);
  assert.equal(partOf(bal, 50n, false), bal / 2n);
  // the box text is rounded down; the old /swap Max sold that text and left dust
  const text = unitsToInput(bal, 18);
  assert.ok(amountUnits(text, 18) < bal);
  // through a JS number an 18-dp balance comes back ABOVE the balance about half the time: never used here
  assert.equal(partOf(1n, 100n, false), 1n);
  assert.equal(amountProblem(bal, bal, false, "ELYSPAD"), null);
  assert.equal(amountProblem(bal + 1n, bal, false, "ELYSPAD"), "Not enough ELYSPAD");
});

test("buy Max keeps HYPE back for gas; a percent never spends into it", () => {
  const one = 10n ** 18n;
  assert.equal(partOf(one, 100n, true), one - GAS_KEEP_WEI);
  assert.equal(partOf(one, 50n, true), one / 2n);
  assert.equal(partOf(GAS_KEEP_WEI / 2n, 100n, true), 0n);
  assert.equal(amountProblem(one, one, true, "X"), "Leave a little HYPE for gas");
  assert.equal(amountProblem(one - GAS_KEEP_WEI, one, true, "X"), null);
  assert.equal(amountProblem(2n * one, one, true, "X"), "Not enough HYPE");
});

test("pool fee label: dynamic-fee and hooked pools no longer print 838.86% / 0.00%", () => {
  // CHAMELEON (Montra): dynamic fee flag 0x800000 behind a hook
  assert.equal(poolFeeLabel({ v: "v4", fee: 8388608, hooks: "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec" }, null), "dynamic fee set by its hook");
  // ELYSPAD: Boxa hook, pool fee 0, 5% taken by the hook
  assert.equal(poolFeeLabel({ v: "v4", fee: 0, hooks: "0x00c002cdae688f39a90cf2ad74c59421c9502acc" }, 500), "5% hook fee");
  assert.equal(poolFeeLabel({ v: "v4", fee: 0, hooks: "0x10f11002b148be522005f9b5d666bef339392aec" }, null), "fee set by its hook");
  assert.equal(poolFeeLabel({ v: "v3", fee: 10000 }, null), "fee 1%");
  assert.equal(poolFeeLabel({ v: "v4", fee: 3000, hooks: "0x0000000000000000000000000000000000000000" }, null), "fee 0.3%");
});

test("router reverts and Elysium send refusals read as plain words", () => {
  // fork: minOut one wei above the router's own answer → InsufficientOutput(uint256,uint256)
  const slip = Object.assign(new Error("x"), { shortMessage: "Execution reverted with reason: custom error 0x2c19b8b8: 0000000000000000000000000000000000000000000646ee72d9cfc6f7c3f48" });
  assert.match(explainElysiumTradeError(slip), /slippage/);
  // fork: deadline in the past → Expired()
  const exp = Object.assign(new Error("x"), { shortMessage: "Execution reverted with reason: custom error 0x203d82d8." });
  assert.match(explainElysiumTradeError(exp), /expired/);
  // the relay's capacity refusal (-32005, data.retryable): nothing was sent
  const busy = Object.assign(new Error("Request exceeds defined limit."), { code: -32005, data: { retryable: true } });
  assert.match(explainElysiumTradeError(busy), /busy.*Nothing was spent/);
  const wrapped = Object.assign(new Error("outer"), { cause: busy });
  assert.match(explainElysiumTradeError(wrapped), /busy/);
  assert.equal(explainElysiumTradeError(Object.assign(new Error("User rejected the request."), { code: 4001 })), "Cancelled in the wallet.");
  assert.match(explainElysiumTradeError(Object.assign(new Error("x"), { name: "WaitForTransactionReceiptTimeoutError" })), /not landed after 3 minutes/);
  assert.match(explainElysiumTradeError(new Error("insufficient funds for gas * price + value")), /Not enough HYPE/);
  // anything else keeps the shared words (binary revert → readable sentence)
  assert.match(explainElysiumTradeError(Object.assign(new Error("x"), { shortMessage: "Execution reverted with reason: \u0004\\K\u0002." })), /without a readable reason/);
});
