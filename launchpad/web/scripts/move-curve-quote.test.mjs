// lib/move/curveQuote.ts: the network-free port of the Sui/Aptos curve pricing the trade panels show
// on every keystroke. Checked against hand-worked numbers, the Move invariants, and the app's
// independent Sui replay (localQuoteBuy / localQuoteSell / withSuiAppFee). Offline.
// Live check (2026-10-31, Sui testnet + Aptos devnet, 3 amounts per side each, app fee 0 and
// Aptos quote_*_app at 100 bps): every field equal, max relative difference 0.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/move/curveQuote.ts");
const S = await import("../lib/move/suiLaunchpad.ts");

// A fresh default Sui market: 1,500 SUI virtual, 1,073M virtual tokens, 793.1M on the curve (6 dp).
const VN = 1_500_000_000_000n, VT = 1_073_000_000_000_000n, CURVE = 793_100_000_000_000n;
const fresh = () => ({ vN: VN, vT: VT, realN: 0n, realT: CURVE, graduated: false, sellCap: 0n });
const after = (s, q) => ({ ...s, vN: s.vN + q.net, vT: s.vT - q.tokensOut, realN: s.realN + q.net, realT: s.realT - q.tokensOut, sellCap: (s.sellCap ?? 0n) + q.tokensOut });

test("rounding helpers are the Move ones", () => {
  assert.equal(C.ceilDiv(0n, 7n), 0n);
  assert.equal(C.ceilDiv(14n, 7n), 2n);
  assert.equal(C.ceilDiv(15n, 7n), 3n);
  assert.equal(C.feeOn(1n, 100n), 1n); // a nonzero rate never charges zero
  assert.equal(C.feeOn(10_000n, 100n), 100n);
  assert.equal(C.feeOn(10_001n, 100n), 101n);
  assert.equal(C.bpsOf(10_099n, 100n), 100n); // the app fee is a floor
  for (const net of [1n, 99n, 12_345_678n]) for (const bps of [0n, 1n, 100n, 3000n]) {
    const g = C.grossForNet(net, bps);
    assert.equal(g - C.feeOn(g, bps), net, `${net}@${bps}`);
    assert.ok(g - 1n - C.feeOn(g - 1n, bps) < net, "smallest gross");
  }
  assert.equal(C.linearDecay(3000n, 0n, 600n), 3000n);
  assert.equal(C.linearDecay(3000n, 599n, 600n), 5n);
  assert.equal(C.linearDecay(3000n, 600n, 600n), 0n);
  assert.equal(C.linearDecay(3000n, 1n, 0n), 0n);
  assert.equal(C.premiumBpsAt({ startAt: 1000n, antiSnipeBps: 3000n, duration: 600n }, false, 1300n), 1500n);
  assert.equal(C.premiumBpsAt({ startAt: 1000n, antiSnipeBps: 3000n, duration: 600n }, true, 1300n), 0n);
  assert.equal(C.premiumBpsAt(null, false, 1300n), 0n);
});

test("buy, hand-worked: 1 SUI at 1% on a fresh market", () => {
  const q = C.curveQuoteBuy(fresh(), 100n, 1_000_000_000n);
  assert.equal(q.fee, 10_000_000n);
  assert.equal(q.net, 990_000_000n);
  // floor(VT - ceil(VN*VT/(VN+net)))
  const want = VT - C.ceilDiv(VN * VT, VN + 990_000_000n);
  assert.equal(q.tokensOut, want);
  assert.equal(q.refund, 0n);
  assert.equal(q.graduates, false);
});

test("buy and sell equal the app's independent Sui replay (no premium, no app fee)", () => {
  let s = fresh();
  for (const pay of [1n, 777n, 10_000_000n, 1_000_000_000n, 123_456_789_012n, 3_000_000_000_000n, 10_000_000_000_000n]) {
    for (const fee of [0n, 100n, 120n, 600n]) {
      const a = C.curveQuoteBuy(s, fee, pay);
      const b = S.localQuoteBuy(s, fee, pay);
      assert.equal(a.tokensOut, b.tokensOut, `buy ${pay}@${fee}`);
      assert.equal(a.fee, b.fee);
      assert.equal(a.net, b.suiIn);
      assert.equal(a.refund, b.refund);
      assert.equal(a.graduates, b.graduates);
    }
    const q = C.curveQuoteBuy(s, 100n, pay);
    if (!q.graduates) s = after(s, q);
  }
  for (const amt of [1n, 10n ** 6n, s.sellCap / 7n, s.sellCap / 2n, s.sellCap]) {
    for (const fee of [0n, 100n, 600n]) {
      const a = C.curveQuoteSell(s, fee, amt);
      const b = S.localQuoteSell(s, fee, amt);
      assert.equal(a.out, b.suiOut, `sell ${amt}@${fee}`);
      assert.equal(a.fee, b.fee);
    }
  }
});

test("app fee matches withSuiAppFee (Sui) and the Aptos quote_buy_app formula", () => {
  const s = fresh();
  for (const pay of [999n, 1_000_000_000n, 50_000_000_000_000n /* past the sell-out */]) {
    for (const app of [1, 25, 100]) {
      const local = C.curveQuoteBuy(s, 100n, pay, { appFeeBps: BigInt(app) });
      const ref = S.withSuiAppFee(pay, app, (p) => S.localQuoteBuy(s, 100n, p));
      assert.equal(local.tokensOut, ref.tokensOut);
      assert.equal(local.appFee, ref.appFee, `app ${pay}@${app}`);
      assert.equal(local.refund, ref.refund);
      assert.equal(local.payment, local.net + local.fee + local.premium + local.appFee + local.refund);
    }
  }
  const s2 = after(s, C.curveQuoteBuy(s, 100n, 5_000_000_000n));
  const sell = C.curveQuoteSell(s2, 100n, s2.sellCap / 3n, { appFeeBps: 100n });
  const ref = S.withSuiSellAppFee(S.localQuoteSell(s2, 100n, s2.sellCap / 3n), 100);
  assert.equal(sell.out, ref.suiOut);
  assert.equal(sell.appFee, ref.appFee);
});

test("sell-out: exactly the tokens left for the smallest input, the rest refunded", () => {
  for (const prem of [0n, 1500n]) {
    const s = fresh();
    const q = C.curveQuoteBuy(s, 100n, 10n ** 16n, { premiumBps: prem });
    assert.equal(q.graduates, true);
    assert.equal(q.tokensOut, CURVE);
    const out = (n) => s.vT - C.ceilDiv(s.vN * s.vT, s.vN + n);
    assert.ok(out(q.net) >= CURVE && out(q.net - 1n) < CURVE, "smallest input");
    assert.equal(q.premium, C.grossForNet(q.net, prem) - q.net);
    assert.equal(q.payment, q.spent + q.refund);
  }
});

test("premium: taken after the fee, rounded up; inferred back from a chain quote", () => {
  const s = fresh();
  const q = C.curveQuoteBuy(s, 100n, 1_000_000_000n, { premiumBps: 2_345n });
  assert.equal(q.premium, C.feeOn(990_000_000n, 2_345n));
  assert.equal(q.net, 1_000_000_000n - q.fee - q.premium);
  assert.equal(C.inferPremiumBps(990_000_000n, q.premium), 2_345n);
  assert.equal(C.inferPremiumBps(990_000_000n, 0n), 0n);
  // Small bases: several rates round to the same premium; the smallest one reproduces it.
  const p = C.feeOn(37n, 1_000n);
  assert.equal(C.feeOn(37n, C.inferPremiumBps(37n, p)), p);
});

test("sell on the curve: capped at the reserve and at what is out of the curve; pool sells may not drain", () => {
  const s = after(fresh(), C.curveQuoteBuy(fresh(), 100n, 2_000_000_000n));
  // The platform's cut counts as sold but was never paid for: selling past the bought tokens hits the reserve cap.
  const withCut = { ...s, sellCap: s.sellCap + 5_000_000_000_000n };
  const all = C.curveQuoteSell(withCut, 100n, withCut.sellCap);
  assert.equal(all.gross, s.realN);
  assert.equal(all.fee, C.feeOn(s.realN, 100n));
  assert.throws(() => C.curveQuoteSell(s, 100n, s.sellCap + 1n), C.CurveQuoteError);
  const pool = { vN: 1_000n, vT: 1_000n, realN: 1_000n, realT: 1_000n, graduated: true };
  assert.ok(C.curveQuoteSell(pool, 0n, 10n ** 12n).gross < 1_000n);
  assert.equal(C.curveQuoteBuy(pool, 0n, 10n ** 12n).graduates, false);
});

test("calibration scales by chain / local and ignores a ratio from a different state", () => {
  assert.equal(C.calibrated(1_000n, null), 1_000n);
  assert.equal(C.calibrated(1_000n, { chain: 990n, local: 1_000n }), 990n);
  assert.equal(C.calibrated(1_000n, { chain: 5_000n, local: 1_000n }), 1_000n);
  assert.equal(C.calibrated(1_000n, { chain: 0n, local: 1_000n }), 1_000n);
});

test("u64 inputs are enforced", () => {
  assert.throws(() => C.curveQuoteBuy(fresh(), 100n, -1n), C.CurveQuoteError);
  assert.throws(() => C.curveQuoteSell(fresh(), 100n, 1n << 64n), C.CurveQuoteError);
});
