#!/usr/bin/env node
// STARKPad's platform fee ON CHAIN (cairo/starkpad/src/fee_locker.cairo, curve pad v2): the pool
// key and fee math, the fee-locker launch calls, the calldata layout the contract reads, the
// contract's split and liquidity rounding mirrored in BigInt, and the deploy gating (nothing
// changes until v2.json / curvePad.json carry the new keys). On-chain behaviour: snforge fork
// tests (cairo/starkpad tests/test_fee_locker_fork.cairo, cairo/starkpad_curve tests/test_v2.cairo)
// and scripts/starknet-fork-onchain-fee.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const K = await import("../lib/starknet/ekubo.ts");
const C = await import("../lib/starknet/constants.ts");
const { V2, V6, tokenCtorV2, STARKPAD_LOCKERS } = await import("../lib/starknet/v2.ts");
const { CURVE_V2 } = await import("../lib/starknet/curvePad.ts");

const Q128 = 1n << 128n;
const q = (bps) => (BigInt(bps) * Q128) / 10_000n;
const LOCKER = "0x0" + "fe".repeat(30) + "e";

test("the pool fee carries tier + creator tax + platform fee, up to 1% + 6% + 6%", () => {
  for (const tier of ["1", "0.3"]) for (const tax of [0, 200, 600]) for (const plat of [0, 100, 600]) {
    const k = C.launchFeeKey(tier, tax, plat);
    assert.equal(k.fee, C.LAUNCH_TIERS[tier].fee + q(tax) + q(plat), `${tier}/${tax}/${plat}`);
    // what the fee locker asserts: fee >= platform + tax + 0.3% base, and below 100%
    assert.ok(k.fee >= q(plat) + q(tax) + q(30) && k.fee < Q128);
    assert.ok(k.tickSpacing > 0 && k.tickSpacing <= 354892, String(k.tickSpacing));
  }
  // no platform fee and no tax: the plain tier, unchanged
  assert.deepEqual(C.launchFeeKey("1"), { fee: C.LAUNCH_FEE, tickSpacing: C.LAUNCH_TICK_SPACING });
  assert.equal(C.launchFeeKey("1", 600).fee, C.launchFeeKey("1", 600, 0).fee);
  assert.equal(C.MAX_ONCHAIN_PLATFORM_FEE_BPS, 600);
});

test("a fee-locker pool always carries the locker as its extension, taxed or not", () => {
  for (const tax of [0, 400]) {
    const k = K.launchPoolKey("0x01", "0x02", "1", tax, V2.taxPool, { address: LOCKER, platformBps: 100 });
    assert.equal(BigInt(k.extension), BigInt(LOCKER));
    assert.equal(k.fee, C.launchFeeKey("1", tax, 100).fee);
  }
  // the older lockers' rules are untouched
  assert.equal(BigInt(K.launchPoolKey("0x01", "0x02").extension), 0n);
});

test("fee-locker launch: token -> locker -> launch(params) -> opening buy; no NFT, no register", () => {
  const token = "0x0" + "1".repeat(63), supplyRaw = 10n ** 27n, pooledRaw = (supplyRaw * 95n) / 100n;
  for (const [tax, plat] of [[0, 100], [600, 600]]) {
    const price = K.launchPrice({ token, quote: C.STRK, supplyTokens: 1e9, startMcapUsd: 5000, quoteUsd: 0.1, taxBps: tax, feeLocker: { address: LOCKER, platformBps: plat } });
    assert.equal(BigInt(price.key.extension), BigInt(LOCKER));
    // single-sided at the opening tick, on the grid: exactly the range the contract derives
    assert.equal(Math.abs(price.initialTick % price.key.tickSpacing), 0);
    const top = Math.floor(C.MAX_TICK / price.key.tickSpacing) * price.key.tickSpacing;
    assert.ok(Math.abs(price.initialTick) < top);
    const o = { protectSecs: 300, maxWalletBps: 200, maxTxBps: 100, holdersBps: 5000, taxBps: tax, burnBps: tax ? 2000 : 0, locker: LOCKER, platformFeeBps: plat, feeLockerId: 7n };
    const calls = K.launchCalls({ creator: "0xc0ffee", name: "Fee", symbol: "FEE", supplyRaw, pooledRaw, salt: "0x1", token, price, quote: C.STRK.address, nftId: 99n, devBuyRaw: 10n ** 20n, allocations: [{ to: "0xa11", raw: 10n ** 25n }], v2: o, feeWallet: "0xfee" });
    const names = calls.map((c) => `${BigInt(c.contract_address) === BigInt(LOCKER) ? "L" : ""}${c.entry_point}`);
    assert.deepEqual(names.slice(0, 5), ["deploy_contract", "transfer", "transfer", "Llaunch", "Lset_creator"]);
    assert.ok(!names.includes("register") && !names.includes("transfer_from") && !names.includes("mint_and_deposit_and_clear_both") && !names.includes("initialize_pool"));
    // the pooled supply goes to the locker; the token is made for the locker
    assert.equal(BigInt(calls[2].calldata[0]), BigInt(LOCKER));
    assert.equal(BigInt(calls[2].calldata[1]), pooledRaw);
    const ctor = tokenCtorV2("Fee", "FEE", supplyRaw, "0xc0ffee", C.STRK.address, o);
    assert.equal(BigInt(ctor[10]), BigInt(LOCKER));
    // LaunchParams as Cairo serializes it: token, quote, fee, spacing, tick (mag, sign), holders, tax, burn, platform
    const lp = calls[3].calldata.map((x) => BigInt(x));
    assert.equal(lp.length, 10);
    assert.deepEqual(lp, [BigInt(token), BigInt(C.STRK.address), price.key.fee, BigInt(price.key.tickSpacing), BigInt(Math.abs(price.initialTick)), price.initialTick < 0 ? 1n : 0n, 5000n, BigInt(tax), BigInt(o.burnBps), BigInt(plat)]);
    assert.deepEqual(calls[4].calldata.map((x) => BigInt(x)), [7n, 0xfeen]);
    // the opening buy trades the fee pool through Ekubo's router (it pays the on-chain fee too)
    const swap = calls.find((c) => c.entry_point === "swap");
    assert.equal(BigInt(swap.calldata[4]), BigInt(LOCKER));
    assert.equal(BigInt(swap.calldata[2]), price.key.fee);
  }
});

// The contract's split (fee_locker.cairo _collect), in BigInt.
function split(Q, fee, plat, tax, holders) {
  const qp = (Q * q(plat)) / fee, qt = (Q * q(tax)) / fee, base = Q - qp - qt;
  const qh = (base * BigInt(holders)) / 10_000n;
  return { platform: qp, tax: qt, holders: qh, creator: base - qh };
}

test("the split pays exactly the platform fee of the pool's input, 0-6%, with or without a 6% tax", () => {
  for (const tier of ["1", "0.3"]) for (const plat of [0, 1, 100, 250, 600]) for (const tax of [0, 600]) {
    const fee = C.launchFeeKey(tier, tax, plat).fee;
    for (const input of [10n ** 18n, 123_456_789_123_456_789_123n, 7n * 10n ** 27n]) {
      // Ekubo: fee = ceil(input * fee / 2^128); the position's fee growth rounds down (a unit or two)
      const Q = (input * fee + Q128 - 1n) / Q128 - 1n;
      const s = split(Q, fee, plat, tax, 5000);
      const want = (input * BigInt(plat)) / 10_000n;
      assert.ok(s.platform <= want + 1n && s.platform + 2n >= want, `${tier} ${plat} ${tax} ${input}: ${s.platform} vs ${want}`);
      const wantTax = (input * BigInt(tax)) / 10_000n;
      assert.ok(s.tax <= wantTax + 1n && s.tax + 2n >= wantTax);
      assert.equal(s.platform + s.tax + s.holders + s.creator, Q);
    }
  }
});

test("lowering the fee moves the freed part to the creator side; the pool fee never changes", () => {
  const fee = C.launchFeeKey("1", 0, 600).fee, Q = 10n ** 24n;
  const at6 = split(Q, fee, 600, 0, 0), at1 = split(Q, fee, 100, 0, 0), at0 = split(Q, fee, 0, 0, 0);
  assert.ok(at6.platform > at1.platform && at1.platform > at0.platform && at0.platform === 0n);
  assert.equal(at1.platform + at1.creator, Q);
  assert.equal(at1.creator - at6.creator, at6.platform - at1.platform);
});

// fee_locker.cairo single_sided_liquidity / Ekubo's deltas, in BigInt: never asks for more.
test("the locker's liquidity rounding never needs more than the pooled supply", () => {
  const sqrtAt = (tick) => BigInt(Math.floor(Math.sqrt(1.000001 ** tick) * 2 ** 64)) << 64n;
  for (const tick of [-9_881_198, -1_000_000, 0, 5_000_000, 9_881_198]) {
    const sp = sqrtAt(tick), su = sqrtAt(88_000_000), sl = sqrtAt(-88_000_000);
    for (const amount of [10n ** 18n, 95n * 10n ** 25n, 10n ** 33n]) {
      const L0 = (amount * sp) >> 128n; // token0 above the price
      const need0 = (((L0 << 128n) * (su - sp)) / su + sp - 1n) / sp; // Ekubo rounds up
      assert.ok(need0 <= amount && need0 * 1_000_000n >= amount * 999_999n, `t0 ${tick} ${amount}`);
      const L1 = (amount << 128n) / sp; // token1 below the price
      const need1 = (L1 * (sp - sl) + Q128 - 1n) >> 128n;
      assert.ok(need1 <= amount && need1 * 1_000_000n >= amount * 999_999n, `t1 ${tick} ${amount}`);
    }
  }
});

test("position amounts for the token page: all token at the opening edge, quote after buys", () => {
  const L = 10n ** 24n, lo = -9_881_198, hi = Math.floor(C.MAX_TICK / 19802) * 19802;
  const atEdge = K.positionAmounts(L, BigInt(Math.round(Math.sqrt(K.priceOfTick(lo)) * 2 ** 64)) << 64n, lo, hi);
  assert.ok(atEdge.amount0 > 0 && atEdge.amount1 < atEdge.amount0 * 1e-9);
  const later = K.positionAmounts(L, BigInt(Math.round(Math.sqrt(K.priceOfTick(lo + 1_000_000)) * 2 ** 64)) << 64n, lo, hi);
  assert.ok(later.amount0 < atEdge.amount0 && later.amount1 > 0);
});

test("gated: nothing changes until the new contracts are written into the configs", () => {
  // v2.json / curvePad.json get feeLocker* / v2 only from cairo/scripts/deploy-fee.mjs on mainnet
  if (!V6) {
    assert.ok(!STARKPAD_LOCKERS.some((l) => BigInt(l) === BigInt(LOCKER)));
    assert.equal(BigInt(STARKPAD_LOCKERS[0]), BigInt(V2.lockerV5 ?? V2.locker));
  } else assert.equal(BigInt(STARKPAD_LOCKERS[0]), BigInt(V6.locker));
  if (!CURVE_V2) assert.equal(CURVE_V2, null);
  else assert.ok(CURVE_V2.protocolFeeMaxBps <= 600);
});
