// lib/tron/feeRouter.ts + the atomic launch entry (lib/tron/bundle.ts, lib/tron/pad.ts): owner
// decisions 2026-10-17 on Tron. The app fee is taken by TronFeeRouter IN THE TRADE'S OWN
// TRANSACTION (buy: bps of the TRX sent; sell: bps of the TRX out; min-out on the net), the opening
// bundle pays it through `launchAndBuyTrxFee`, the bundler takes at most 1%, and the pages disclose
// "App fee X%", "Platform keeps X% of creator fees" and the 90-day platform LP lock.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const fr = await import("../lib/tron/feeRouter.ts");
const b = await import("../lib/tron/bundle.ts");
const pad = await import("../lib/tron/pad.ts");
const ev = await import("../lib/tron/events.ts");
const d = await import("../lib/tron/deployments.ts");
const { hexToTron, tronToEvm } = await import("../lib/tron/address.ts");
const { APP_SWAP_FEE_BPS } = await import("../lib/appFee.ts");
const { decodeFunctionData } = await import("viem");
const { tronFeeRouterAbi } = await import("../lib/tron/abi/tronFeeRouter.ts");
const { tronLaunchpadAbi } = await import("../lib/tron/abi/tronLaunchpad.ts");
const { timelockLockerAbi } = await import("../lib/tron/abi/timelockLocker.ts");
const { launchBundlerAbi } = await import("../lib/tron/abi/launchBundler.ts");

const TRX = 1_000_000n;
const W = (i) => hexToTron(`0x${(i + 1).toString(16).padStart(40, "0")}`);
const fn = (abi, name) => abi.find((x) => x.type === "function" && x.name === name);

test("the synced ABIs carry the 2026-10-17 contract surface", () => {
  for (const n of ["buyCurve", "sellCurve", "buyPair", "sellPair", "appFeeBps", "setAppFeeBps", "withdrawEscrow", "escrowedTrx", "quoteBuyPair", "quoteSellPair", "MAX_APP_FEE_BPS", "hub", "pad"]) {
    assert.ok(fn(tronFeeRouterAbi, n), `TronFeeRouter.${n}`);
  }
  assert.ok(tronFeeRouterAbi.find((x) => x.type === "event" && x.name === "AppFee"));
  for (const n of ["platformShareBps", "setPlatformShareBps", "MAX_PLATFORM_SHARE_BPS"]) assert.ok(fn(timelockLockerAbi, n), `TimelockLocker.${n}`);
  assert.ok(fn(tronLaunchpadAbi, "launchAndBuyTrxFee"));
  assert.ok(fn(tronLaunchpadAbi, "MAX_APP_FEE_BPS"));
});

test("atomic splits: buy fee off the TRX sent, sell fee off the TRX out, rounded down like the router", () => {
  assert.deepEqual(fr.atomicBuySplit(10_000n * TRX, 30), { fee: 30n * TRX, net: 9_970n * TRX });
  assert.deepEqual(fr.atomicBuySplit(3_333_333n, 30), { fee: 9_999n, net: 3_323_334n });
  assert.deepEqual(fr.atomicBuySplit(10n * TRX, 0), { fee: 0n, net: 10n * TRX });
  assert.deepEqual(fr.atomicBuySplit(10n * TRX, 100), { fee: 100_000n, net: 9_900_000n });
  assert.deepEqual(fr.atomicSellSplit(2_000n * TRX, 30), { fee: 6n * TRX, receive: 1_994n * TRX });
  assert.deepEqual(fr.atomicSellSplit(0n, 30), { fee: 0n, receive: 0n });
  assert.equal(fr.tronAppFeeBps(null), APP_SWAP_FEE_BPS);
  assert.equal(fr.tronAppFeeBps(45), 45);
  assert.equal(fr.TRON_APP_FEE_CAP_BPS, 100);
  assert.equal(fr.TRON_PLATFORM_SHARE_CAP_BPS, 5000);
});

test("router calls: buys carry the GROSS TRX as call_value, sells bind the NET floor", () => {
  const tok = W(7);
  const b1 = fr.frBuyCurveCall(tok, 123n, 99n);
  assert.equal(b1.signature, "buyCurve(address,uint256,uint256)");
  assert.deepEqual(decodeFunctionData({ abi: tronFeeRouterAbi, data: b1.data }).args, [tronToEvm(tok), 123n, 99n]);
  assert.equal(fr.frSellCurveCall(tok, 5n, 4n, 9n).signature, "sellCurve(address,uint256,uint256,uint256)");
  assert.equal(fr.frBuyPairCall(tok, 1n, 9n).signature, "buyPair(address,uint256,uint256)");
  const s = fr.frSellPairCall(tok, 50n, 40n, 9n);
  assert.equal(s.signature, "sellPair(address,uint256,uint256,uint256)");
  assert.deepEqual(decodeFunctionData({ abi: tronFeeRouterAbi, data: s.data }).args, [tronToEvm(tok), 50n, 40n, 9n]);
});

const INPUT = { name: "T", symbol: "T", metadataURI: "ipfs://x", mode: 1, category: 0, taxBps: 0, lpMode: 1, launchTaxBps: 0, launchTaxDuration: 0, lockDuration: 7_776_000 };

test("opening bundle: launchAndBuyTrxFee, call_value = creation fee + legs + appFeeOf(legs)", () => {
  const r = [W(1), W(2)];
  const a = [1_000n * TRX, 2_000n * TRX];
  const c = b.launchBundleCall(INPUT, { virtualBase: 15_000n * TRX, defaultVirtualBase: 15_000n * TRX, creationFee: 5n * TRX, recipients: r, amounts: a, deadline: 77n, appFeeBps: 30 });
  assert.equal(c.functionName, "launchAndBuyTrxFee");
  assert.equal(c.callValue, 5n * TRX + 3_000n * TRX + 9n * TRX);
  const dd = decodeFunctionData({ abi: tronLaunchpadAbi, data: c.call.data });
  assert.equal(dd.functionName, "launchAndBuyTrxFee");
  assert.equal(dd.args[1], 0n, "default curve = virtualBase 0");
  assert.deepEqual(dd.args[2], r.map(tronToEvm));
  assert.deepEqual(dd.args[3], a);
  assert.equal(dd.args[4], 30);
  const custom = b.launchBundleCall(INPUT, { virtualBase: 3_100n * TRX, defaultVirtualBase: 15_000n * TRX, creationFee: 0n, recipients: r, amounts: a, deadline: 77n, appFeeBps: 100 });
  assert.equal(decodeFunctionData({ abi: tronLaunchpadAbi, data: custom.call.data }).args[1], 3_100n * TRX);
  assert.equal(custom.callValue, 3_000n * TRX + 30n * TRX);
  assert.throws(() => b.launchBundleCall(INPUT, { virtualBase: 1n, defaultVirtualBase: 1n, creationFee: 0n, recipients: r, amounts: a, deadline: 1n, appFeeBps: 101 }), /0-1%/);
  // no fee router: the legacy entry, unchanged
  assert.equal(b.launchBundleCall(INPUT, { virtualBase: 1n, defaultVirtualBase: 1n, creationFee: 0n, recipients: r, amounts: a, deadline: 1n }).functionName, "launchAndBuyTrx");
});

test("single opening buy: launchAndBuyTrxFee with the creator as the one leg, fee on top", () => {
  const c = pad.buildLaunchCall(INPUT, { virtualBase: 15_000n * TRX, defaultVirtualBase: 15_000n * TRX, creationFee: 0n, creator: W(3), openingBuySun: 500n * TRX, deadline: 5n, appFeeBps: 30 });
  assert.equal(c.functionName, "launchAndBuyTrxFee");
  assert.equal(c.callValue, 500n * TRX + 1_500_000n);
  const dd = decodeFunctionData({ abi: tronLaunchpadAbi, data: c.call.data });
  assert.deepEqual(dd.args[2], [tronToEvm(W(3))]);
  assert.deepEqual(dd.args[3], [500n * TRX]);
  // launch-only stays launchTrx (nothing trades, nothing to charge)
  assert.equal(pad.buildLaunchCall(INPUT, { virtualBase: 1n, defaultVirtualBase: 1n, creationFee: 0n, creator: W(3), openingBuySun: 0n, deadline: 5n, appFeeBps: 30 }).functionName, "launchTrx");
});

test("bundler chunks: feeBps capped at 100 (the contract's new MAX_FEE_BPS)", () => {
  const c = b.chunkCall(W(9), [W(1)], [1_000n * TRX], [1n], 100, 1n);
  assert.equal(c.callValue, 1_010n * TRX);
  assert.equal(decodeFunctionData({ abi: launchBundlerAbi, data: c.call.data }).args[4], 100);
  assert.throws(() => b.chunkCall(W(9), [W(1)], [1n], [1n], 101, 1n), /0-1%/);
});

test("disclosure lines", () => {
  assert.equal(fr.appFeeLine(30), "App fee 0.3%");
  assert.equal(fr.appFeeLine(100), "App fee 1%");
  assert.equal(fr.platformShareLine(2500), "Platform keeps 25% of creator fees (owner-adjustable up to 50%)");
  assert.equal(fr.platformShareLine(0, false), "Platform keeps 0% of creator fees");
  assert.equal(fr.TRON_LP_LOCK_DISCLOSURE, "LP locked 90 days, then released to the platform (it can withdraw the liquidity)");
});

test("a curve trade made through the fee router is shown under the real wallet", () => {
  const router = W(40), alice = W(41), token = W(42);
  const row = (txid, trader, isBuy) => ({ token, trader, isBuy, baseAmount: 1n, tokenAmount: 1n, virtualBase: 1n, virtualToken: 1n, tokensSold: 1n, timestamp: 1, txid, priceTrx: 1 });
  const appFee = (txid, trader, isBuy, onPair = false) => ({
    block_number: 1, block_timestamp: 1, contract_address: router, event_name: "AppFee", transaction_id: txid,
    result: { trader: tronToEvm(trader), token: tronToEvm(token), isBuy: String(isBuy), onPair: String(onPair), quoteAmount: "1", fee: "0" },
  });
  const out = ev.withRouterTraders(
    [row("a", router, true), row("b", router, false), row("c", W(43), true), row("d", router, true)],
    router,
    [appFee("a", alice, true), appFee("b", alice, true) /* wrong side */, appFee("d", alice, true, true) /* a pair trade */],
  );
  assert.equal(out[0].trader, alice);
  assert.equal(out[1].trader, router, "side mismatch: left as the router");
  assert.equal(out[2].trader, W(43));
  assert.equal(out[3].trader, router, "a pair AppFee never relabels a curve row");
});

test("NEXT_PUBLIC_TRON_*_FEE_ROUTER switches the atomic path on, a malformed value does not", () => {
  const PAD = "TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq";
  const on = d.tronChainsFrom({ NEXT_PUBLIC_TRON_NILE_PAD: PAD, NEXT_PUBLIC_TRON_NILE_FEE_ROUTER: W(5) });
  const nile = on.find((c) => c.network === "nile");
  assert.equal(nile.feeRouter, W(5));
  assert.equal(fr.hasFeeRouter(nile), true);
  const off = d.tronChainsFrom({ NEXT_PUBLIC_TRON_NILE_PAD: PAD, NEXT_PUBLIC_TRON_NILE_FEE_ROUTER: "0xdead" });
  assert.equal(off.find((c) => c.network === "nile").feeRouter, "");
  assert.equal(fr.hasFeeRouter(off.find((c) => c.network === "nile")), false);
  assert.equal(fr.hasFeeRouter(null), false);
});

test("the 1% launch allocation: pool side 190M, cap 1%, disclosure line, ABI names match Arc", async () => {
  const c = await import("../lib/tron/curve.ts");
  assert.equal(c.GRAD_LP_SUPPLY, 190_000_000n * 10n ** 18n);
  assert.equal(c.TOTAL_SUPPLY - c.CURVE_SUPPLY - c.GRAD_LP_SUPPLY, c.TOTAL_SUPPLY / 100n);
  assert.equal(c.MAX_PLATFORM_SUPPLY_BPS, 100);
  for (const n of ["platformSupplyBps", "platformSupplyOf", "MAX_PLATFORM_SUPPLY_BPS", "setPlatformSupplyBps"]) assert.ok(fn(tronLaunchpadAbi, n), n);
  for (const n of ["PlatformSupplyBpsSet", "PlatformSupplyTaken"]) assert.ok(tronLaunchpadAbi.find((x) => x.type === "event" && x.name === n), n);
  assert.match(fr.platformSupplyLine(100), /^1% of the supply is the platform's: held by the pad until graduation/);
  assert.ok(fn(tronLaunchpadAbi, "platformSupplyHeld"));
  assert.ok(tronLaunchpadAbi.find((x) => x.type === "event" && x.name === "PlatformSupplyReleased"));
});
