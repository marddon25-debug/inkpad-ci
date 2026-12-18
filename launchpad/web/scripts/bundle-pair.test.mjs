// Uni-stock PAIR bundles (lib/arcBundlePair.ts): the user pays and receives USDC, the bundle wallets trade in the stock.
// Pins the split / fee / cash-out arithmetic and the engine's pair wiring (proven on an Arc fork 2026-11-02:
// test9/UniTSLA fund -> 3 buys -> 3 sells -> fee in UniTSLA at the fee wallet -> sweep).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register("./ts-esm-hook.mjs", import.meta.url);
const m = await import("../lib/arcBundlePair.ts");
const { GAS_BUFFER_USDC } = await import("../lib/arcWalletBundle.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const U = (n) => BigInt(Math.round(n * 1e6));
const E18 = 10n ** 18n;

test("the stock that arrived is split pro rata to the USDC buys, never more than arrived, dust to the largest", () => {
  // the fork run: 2 / 3 / 5 USDC, 0.023456789012345678 UniTSLA arrived
  const arrived = 23_456_789_012_345_678n;
  const s = m.splitProRata(arrived, [U(2), U(3), U(5)]);
  assert.deepEqual(s, [4_691_357_802_469_135n, 7_037_036_703_703_703n, 11_728_394_506_172_840n]);
  assert.equal(s.reduce((a, b) => a + b, 0n), arrived);
  // dust goes to the biggest buyer; zero-weight wallets get nothing
  assert.deepEqual(m.splitProRata(10n, [1n, 1n, 1n]), [4n, 3n, 3n]);
  assert.deepEqual(m.splitProRata(10n, [0n, 5n, 0n]), [0n, 10n, 0n]);
  assert.deepEqual(m.splitProRata(0n, [1n, 2n]), [0n, 0n]);
  assert.deepEqual(m.splitProRata(7n, [0n, -3n]), [0n, 0n]);
  for (const [t, w] of [[1n, [3n, 7n]], [E18 + 1n, [U(1), U(1), U(1)]], [999_999n, [1n, 2n, 3n, 4n]]]) {
    assert.equal(m.splitProRata(t, w).reduce((a, b) => a + b, 0n), t);
  }
});

test("opening a pair bundle: ONE instant buy for the buys + each wallet's USDC gas; 5 USDC minimum; no USDC fee", () => {
  const c = m.pairOpenCost([U(2), U(3), 0n, U(5)]);
  assert.deepEqual(c, { instant: U(10), gas: 3n * GAS_BUFFER_USDC, total: U(10) + 3n * GAS_BUFFER_USDC });
  assert.equal(m.PAIR_MIN_USDC, U(5));
  assert.match(m.pairOpenError([U(1), U(2)], null), /start at 5 USDC/);
  assert.match(m.pairOpenError([], null), /at least one wallet/);
  assert.match(m.pairOpenError([U(5)], U(5)), /Not enough USDC/); // 5 + 0.05 gas
  assert.equal(m.pairOpenError([U(5)], U(5.05)), null);
});

test("each wallet's bundle fee is in the stock, floored like the engine (fee = share*bps/1e4, swapIn = share - fee)", () => {
  const arrived = 23_456_789_012_345_678n;
  const p = m.pairFundPlan([U(2), U(3), U(5)], arrived, 300);
  assert.deepEqual(p.fee, [140_740_734_074_074n, 211_111_101_111_111n, 351_851_835_185_185n]); // fork: fee wallet +0.000703... per buys
  p.stock.forEach((s, i) => assert.equal(p.swapIn[i] + p.fee[i], s));
  assert.deepEqual(p.gas, [GAS_BUFFER_USDC, GAS_BUFFER_USDC, GAS_BUFFER_USDC]);
  assert.equal(m.pairFeeOf(0n, 300), 0n);
  assert.equal(m.pairFeeOf(-1n, 300), 0n);
  assert.equal(m.pairFeeOf(10_000n, 0), 0n);
  assert.equal(m.pairFeeOf(2_251_442_013_034_551n, 300), 67_543_260_391_036n); // fork: wallet 1's sell fee
});

test("USDC sizes <-> stock at the stock's USD price; unpriced = 0, never a guess", () => {
  assert.equal(m.usdToStock(U(450), 450, 18), E18); // 450 USDC at $450 = 1 UniTSLA
  assert.equal(m.usdToStock(U(1), 0, 18), 0n);
  assert.equal(m.usdToStock(U(1), NaN, 18), 0n);
  assert.equal(m.stockToUsd6(E18 / 2n, 450, 18), U(225));
  assert.equal(m.stockToUsd6(E18, -1, 18), 0n);
  // round trip loses at most a wei of stock
  const s = m.usdToStock(U(123.456789), 431.27, 18);
  assert.ok(m.stockToUsd6(s, 431.27, 18) <= U(123.456789) && U(123.456789) - m.stockToUsd6(s, 431.27, 18) <= 1n);
});

test("cash out sends every wallet's whole stock to the connected wallet and sells it ONCE", () => {
  const c = m.pairCashOutPlan([2_183_898_752_643_515n, 0n, 10_702_417_326_543_786n, -5n]);
  assert.deepEqual(c.send, [2_183_898_752_643_515n, 0n, 10_702_417_326_543_786n, 0n]);
  assert.equal(c.total, 12_886_316_079_187_301n);
});

test("engine wiring: quote read once per token; pairs skip the USDC-only one-tx routers; fees in the stock; instant route stubbable", () => {
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /functionName: "quoteOf", args: \[getAddress\(token\)\]/);
  assert.match(eng, /interface Venue \{ venue: Address; router: Address \| null; quote: Address \}/);
  assert.match(eng, /if \(pairQ\) p = \{ \.\.\.p, oneTx: false \};/);
  assert.match(eng, /USDC-only contracts/);
  assert.match(eng, /const asset = side === "sell" \? token : v\.quote;/);
  assert.match(eng, /export function stockFeeCalls\(/);
  assert.match(eng, /buyStock: \(usdcTotal: bigint\) => Promise<bigint>/);
  assert.match(eng, /export async function sweepQuote\(/);
  assert.match(eng, /export const NO_BUYERS_TEXT = "No buyers in the pool yet: nothing to sell into"/);
  assert.match(eng, /"0x7c9c6e8f": \(_s, pair\) => \(pair \? NO_BUYERS_TEXT/);
  // USDC tokens keep the exact USDC fee transaction
  assert.match(eng, /: \[feeCall\(s\.buyFee, referrer\)\]/);
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /if \(pair\) return pairOpen\(legs, buildMode !== "fund"\)/);
  assert.match(dash, /Cash out to USDC/);
});
