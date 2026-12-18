// lib/tron/curve.ts against TronLaunchpad.sol's quoteBuy / quoteSell / _effectiveTax /
// _curveBuy / _curveSell: the default curve is vb = 15,000 TRX (15000e6 sun), vt = 1e27 wei,
// 1% trade fee, CURVE_SUPPLY 8e26, graduation target 4 x vb.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/tron/curve.ts");

const VB = 15_000n * 1_000_000n;
const FEE = 100;
const fresh = () => c.freshCurve(VB);

test("fresh curve: target 4 x vb, opening price vb/1e9 TRX, mcap = vb", () => {
  const s = fresh();
  assert.equal(s.gradTarget, 60_000n * 1_000_000n);
  assert.equal(s.virtualToken, 10n ** 27n);
  assert.ok(Math.abs(c.priceTrx(s.virtualBase, s.virtualToken) - 1.5e-5) < 1e-15);
  assert.ok(Math.abs(c.mcapTrx(s.virtualBase, s.virtualToken) - 15_000) < 1e-6);
  assert.equal(c.progressBps(s), 0);
});

test("buy: constant product with floor, 1% fee on the way in (independent arithmetic)", () => {
  const s = fresh();
  const baseIn = 1_000n * 1_000_000n;
  const q = c.quoteBuy(s, baseIn, FEE, 0);
  const fee = baseIn / 100n;
  const k = VB * 10n ** 27n;
  const expectOut = 10n ** 27n - k / (VB + baseIn - fee);
  assert.equal(q.fee, fee);
  assert.equal(q.tokensOut, expectOut);
  assert.equal(q.tokensOutNet, expectOut);
  assert.equal(q.baseSpent, baseIn);
  assert.equal(q.refund, 0n);
  assert.equal(q.next.realBase, baseIn - fee);
  assert.equal(q.next.virtualBase - q.next.realBase, VB, "virtualBase - realBase is invariant");
  assert.ok(c.priceTrx(q.next.virtualBase, q.next.virtualToken) > c.priceTrx(s.virtualBase, s.virtualToken));
  assert.equal(q.graduates, false);
});

test("buy tax is taken in tokens on the GROSS output", () => {
  const q = c.quoteBuy(fresh(), 500n * 1_000_000n, FEE, 200);
  assert.equal(q.taxTokens, (q.tokensOut * 200n) / 10000n);
  assert.equal(q.tokensOutNet, q.tokensOut - q.taxTokens);
});

test("clamp at CURVE_SUPPLY: exact base moved, unspent TRX + its fee refunded, graduates at 4 x vb", () => {
  const s = fresh();
  const baseIn = 1_000_000n * 1_000_000n; // 1M TRX into a 60k TRX curve
  const q = c.quoteBuy(s, baseIn, FEE, 0);
  assert.equal(q.tokensOut, c.CURVE_SUPPLY);
  assert.equal(q.usedIn, 4n * VB, "k / (vt - 8e26) = 5 vb exactly");
  assert.equal(q.next.realBase, q.next.gradTarget);
  assert.equal(q.graduates, true);
  assert.equal(q.next.graduated, true);
  assert.equal(q.baseSpent + q.refund, baseIn, "every sun is either spent or refunded");
  // the fee kept is the fee on what was used (rounded in the pool's favour)
  const unused = baseIn - baseIn / 100n - 4n * VB;
  const refundFee = (unused * 100n) / 9900n;
  assert.equal(q.refund, unused + refundFee);
  assert.equal(q.fee, baseIn / 100n - refundFee);
  assert.throws(() => c.quoteBuy(q.next, 1n, FEE, 0), /NotCurve/);
});

test("graduation by realBase alone (exact fill) also graduates", () => {
  // Buying exactly what moves the curve to 4vb (gross of fee) sells out the supply.
  const need = (4n * VB * 10000n + 9899n) / 9900n; // effIn >= 4vb
  const q = c.quoteBuy(fresh(), need, FEE, 0);
  assert.equal(q.graduates, true);
});

test("sell: ceil rounding favours the pool; fee and tax off the gross", () => {
  const b = c.quoteBuy(fresh(), 2_000n * 1_000_000n, FEE, 0);
  const s1 = b.next;
  const tokens = b.tokensOut / 3n;
  const q = c.quoteSell(s1, tokens, FEE, 150);
  const k = s1.virtualBase * s1.virtualToken;
  const nv = c.ceilDiv(k, s1.virtualToken + tokens);
  assert.equal(q.grossOut, s1.virtualBase - nv);
  assert.equal(q.fee, (q.grossOut * 100n) / 10000n);
  assert.equal(q.tax, (q.grossOut * 150n) / 10000n);
  assert.equal(q.baseOut, q.grossOut - q.fee - q.tax);
});

test("sell-all after many buys returns the curve to its opening virtual base (within rounding)", () => {
  let s = fresh();
  const bought = [];
  const sizes = [1, 7, 250, 3, 1999, 42, 12_345, 5, 777, 3_000].map((t) => BigInt(t) * 1_000_000n + 123n);
  for (const x of sizes) {
    const q = c.quoteBuy(s, x, FEE, 0);
    bought.push(q.tokensOut);
    s = q.next;
  }
  for (const t of bought.reverse()) s = c.quoteSell(s, t, FEE, 0).next;
  assert.equal(s.tokensSold, 0n);
  assert.equal(s.virtualToken, 10n ** 27n);
  assert.ok(s.realBase >= 0n);
  assert.ok(s.virtualBase - VB <= 20n, `left ${s.virtualBase - VB} sun on the curve`);
  assert.equal(s.virtualBase - s.realBase, VB);
});

test("a sell that the rounding would overpay is clamped to realBase", () => {
  const s = { ...fresh(), realBase: 5n, virtualBase: VB + 5n, virtualToken: 10n ** 27n - 10n ** 24n, tokensSold: 10n ** 24n };
  const q = c.quoteSell(s, 10n ** 24n, 0, 0);
  assert.equal(q.grossOut, 5n);
  assert.equal(q.next.realBase, 0n);
});

test("effective tax: 5% steps over equal time slices, floored at the base", () => {
  const sched = { baseTaxBps: 100, launchTaxBps: 3000, launchTaxDuration: 3600, createdAt: 1_000_000 };
  const at = (dt) => c.effectiveTaxBps(sched, 1_000_000 + dt);
  assert.equal(at(0), 3000);
  assert.equal(at(599), 3000);
  assert.equal(at(600), 2500); // 6 steps of 600 s
  assert.equal(at(3000), 500);
  assert.equal(at(3599), 500);
  assert.equal(at(3600), 100);
  assert.equal(at(99_999), 100);
  assert.equal(c.effectiveTaxBps({ ...sched, launchTaxDuration: 0 }, 1_000_000), 100);
  assert.equal(c.effectiveTaxBps({ ...sched, launchTaxBps: 100 }, 1_000_000), 100);
  // last step never undershoots the base: 2% launch over 1% base = 1 step
  assert.equal(c.effectiveTaxBps({ baseTaxBps: 100, launchTaxBps: 200, launchTaxDuration: 100, createdAt: 0 }, 50), 200);
});

test("progress and units helpers", () => {
  assert.equal(c.progressBps({ realBase: 30_000n * 1_000_000n, gradTarget: 60_000n * 1_000_000n, graduated: false }), 5000);
  assert.equal(c.progressBps({ realBase: 0n, gradTarget: 1n, graduated: true }), 10000);
  assert.equal(c.parseUnits("1.5", 6), 1_500_000n);
  assert.equal(c.parseUnits("0.0000001", 6), null);
  assert.equal(c.parseUnits("abc", 6), null);
  assert.equal(c.formatUnits(1_234_567_890n, 6, 2), "1,234.56");
  assert.equal(c.withSlippage(10_000n, 300), 9_700n);
  assert.equal(c.openingVirtualBase({ virtualBase: VB + 77n, realBase: 77n }), VB);
});
