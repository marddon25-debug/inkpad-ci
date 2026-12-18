// lib/stellar/curve.ts against the contract (contracts/stellar/pad_launch/pad/src/math.rs):
// exact numbers from testnet events, round trips, and the sell-out cap's minimality.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/stellar/curve.ts");
const { ONE, VIRTUAL_TOKEN, CURVE_SUPPLY, FINAL_VT } = c;

test("dev buy on a fresh testnet market matches the chain exactly", () => {
  // testnet profile: virtual 100 XLM, fee 100 bps, dev buy 5 XLM -> 506083849452120 units
  const q = c.quoteBuy(c.freshCurve(100n * ONE, 100n), 5n * ONE);
  assert.equal(q.tokensOut, 506083849452120n);
  assert.equal(q.fee, 500000n);
  assert.equal(q.graduates, false);
});

test("buy, sell and the graduating buy reproduce testnet Trade events", () => {
  // States and results read from the testnet pad's Trade events (2026-10-15).
  const m1 = { vN: 1049500000n, vT: 10223916150547880n, realXlm: 49500000n, realTokens: 7424916150547880n, feeBps: 100n, virtualXlm: 1000000000n };
  const b = c.quoteBuy(m1, 200000000n);
  assert.equal(b.tokensOut, 1622713745738260n);
  assert.equal(b.fee, 2000000n);
  const m2 = c.applyBuy(m1, b);
  assert.equal(m2.vN, 1247500000n);
  assert.equal(m2.vT, 8601202404809620n);
  const s = c.quoteSell(m2, 811356872869130n);
  assert.equal(s.xlmOut + s.fee, 107533739n);
  assert.equal(s.fee, 1075338n);
  const m3 = c.applySell(m2, 811356872869130n, s);
  assert.equal(m3.vN, 1139966261n);
  assert.equal(m3.vT, 9412559277678750n);
  const g = c.quoteBuy(m3, 10_000n * ONE);
  assert.equal(g.graduates, true);
  assert.equal(g.tokensOut, 6613559277678750n);
  assert.equal(g.xlmSpent - g.fee, 2693545710n);
  assert.equal(g.fee, 27207533n);
  assert.equal(c.xlmToGraduate(m3), g.xlmSpent);
  const end = c.applyBuy(m3, g);
  assert.equal(end.vT, FINAL_VT);
  assert.equal(end.vN, 3833511971n);
});

test("the sell-out cap spends the minimal gross: one stroop less does not take the curve", () => {
  for (const v of [100n * ONE, 5200n * ONE, 23000n * ONE]) {
    for (const bps of [0n, 1n, 50n, 100n]) {
      let m = c.freshCurve(v, bps);
      m = c.applyBuy(m, c.quoteBuy(m, v / 3n));
      const need = c.xlmToGraduate(m);
      const q = c.quoteBuy(m, need * 2n);
      assert.equal(q.graduates, true);
      assert.equal(q.xlmSpent, need);
      assert.equal(q.tokensOut, m.realTokens);
      const less = c.quoteBuy(m, need - 1n);
      assert.equal(less.graduates, false, `need-1 must not sell out (v ${v}, bps ${bps})`);
      assert.ok(less.tokensOut < m.realTokens);
      assert.ok(c.netOf(need, bps) >= c.curveInFor(m.vN, m.vT, m.realTokens));
      assert.ok(c.netOf(need - 1n, bps) < c.curveInFor(m.vN, m.vT, m.realTokens));
    }
  }
});

test("buy then sell back never profits, and k never falls", () => {
  let m = c.freshCurve(5200n * ONE, 100n);
  for (const x of [1n, 7n, 1000n, ONE, 123_456_789_012n]) {
    const k0 = m.vN * m.vT;
    const b = c.quoteBuy(m, x);
    if (b.tokensOut === 0n) continue;
    const m1 = c.applyBuy(m, b);
    assert.ok(m1.vN * m1.vT >= k0);
    const s = c.quoteSell(m1, b.tokensOut);
    assert.ok(s.xlmOut <= x, `x ${x} back ${s.xlmOut}`);
    m = c.applySell(m1, b.tokensOut, s);
    assert.ok(m.vN * m.vT >= k0);
  }
});

test("curve constants and display helpers", () => {
  assert.equal(VIRTUAL_TOKEN - CURVE_SUPPLY, FINAL_VT);
  assert.equal(c.progressBps(CURVE_SUPPLY), 0);
  assert.equal(c.progressBps(0n), 10_000);
  // mainnet plan (2026-10-15 repricing): 23,000 XLM virtual opens near 21.4k XLM mcap
  const open = c.mcapXlm(23_000n * ONE, VIRTUAL_TOKEN);
  assert.ok(Math.abs(open - 23_000 * 1e9 / 1.073e9) < 1);
  assert.equal(c.withSlippage(10_000n, 100), 9_900n);
  assert.equal(c.parseUnits("1.5"), 15_000_000n);
  assert.equal(c.parseUnits("0.00000001"), null);
  assert.equal(c.formatUnits(15_000_000n), "1.5");
  assert.equal(c.soroswapOut(10_000_000n, 2863511971n, 2018493506768512n) > 0n, true);
});
