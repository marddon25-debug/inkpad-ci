#!/usr/bin/env node
// THE ATOMIC APP FEE + THE PLATFORM SHARE OF CREATOR FEES ON THE MOVE PADS (2026-10-17 packages).
//
// Sui `buy_with_app_fee` / `buy_with_clock_and_app_fee` / `sell_with_app_fee` and Aptos `buy_app` /
// `sell_app` / `bundle_buy_app` / `create_v3_app` take the app's fee INSIDE the trade call (cap 1%,
// recipient = the platform treasury). This pins: the gating (only the mainnet packages, published
// from that source, get it), the PTB / payload shapes, the exact replay of the modules' app-fee
// arithmetic (sell-out shrink included), bundles paying it inside each leg (no separate transfer),
// and the disclosure lines. The on-chain amounts themselves are measured by the localnet rehearsal
// (contracts/ops/move-mainnet-2026-10-12/rehearse-{sui,aptos}.ts). Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64, normalizeSuiAddress } from "@mysten/sui/utils";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/move/suiLaunchpad.ts");
const A = await import("../lib/move/aptosLaunchpad.ts");
const AB = await import("../lib/move/aptosBundle.ts");
const D = await import("../lib/move/feeDisclosure.ts");
const M = await import("../lib/move/mainnet.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.join(here, rel), "utf8");
const B = 10_000n;
const PKG = `0x${"ab".repeat(32)}`;
const COIN = `0x${"cd".repeat(32)}::rcat::RCAT`;
const SENDER = normalizeSuiAddress(`0x${"5e".repeat(32)}`);
const MK = { objectId: normalizeSuiAddress(`0x${"4b".repeat(32)}`), initialSharedVersion: "7" };
const CFG_NEW = { network: "mainnet", graphqlUrl: "x", rpcUrl: "x", packageId: PKG, callPackageId: PKG, launchpadObject: `0x${"1a".repeat(32)}`, decimals: 6, nativeDecimals: 9, appFeeEntry: true };
const CFG_OLD = { ...CFG_NEW, network: "testnet", appFeeEntry: false };
const calls = (data) => data.commands.filter((c) => c.MoveCall).map((c) => c.MoveCall.function);
const u64In = (data, arg) => BigInt(bcs.u64().parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));
const fresh = () => ({ vN: 4_200_000_000_000n, vT: 1_073_000_000_000_000n, realN: 0n, realT: 793_100_000_000_000n, graduated: false });

// The Sui module's arithmetic, written from launchpad.move (execute_buy_with_app_fee).
function suiModuleBuy(state, feeBps, paid, bps) {
  const appMax = (paid * BigInt(bps)) / B;
  const q = S.localQuoteBuy(state, feeBps, paid - appMax);
  const used = paid - appMax - q.refund;
  const fair = bps === 0 ? 0n : (used * BigInt(bps)) / (B - BigInt(bps));
  const app = bps === 0 ? 0n : fair < appMax ? fair : appMax;
  return { tokens: q.tokensOut, app, refund: q.refund + appMax - app, spent: used + app };
}

test("gating: only a mainnet Sui entry (the current source) and the current mainnet Aptos v3 module take the app fee in the call", () => {
  const sui = M.suiMainnetConfig({ network: "mainnet", packageId: `0x${"11".repeat(32)}`, launchpadObject: `0x${"22".repeat(32)}` });
  assert.equal(S.suiLaunchpadConfig(sui).appFeeEntry, true);
  assert.equal(S.suiLaunchpadConfig({ ...sui, network: "testnet" }).appFeeEntry, false);
  assert.equal(A.aptosAppFeeEntry({ network: "mainnet", aptosAbi: "v3" }), true);
  assert.equal(A.aptosAppFeeEntry({ network: "testnet", aptosAbi: "v3" }), false);
  assert.equal(A.aptosAppFeeEntry({ network: "mainnet", aptosAbi: "v3" }, "v2", false), false, "a legacy module never");
  assert.equal(S.suiAppFeeBps(CFG_OLD), 0);
  assert.equal(S.suiAppFeeBps(CFG_NEW), 30, "the app's live rate (lib/appFee.ts default 0.3%)");
  assert.equal(A.aptosAppFeeBps({ appFeeEntry: false }), 0);
  assert.equal(A.aptosAppFeeBps({ appFeeEntry: true }), 30);
});

test("Sui quotes replay the module exactly: app fee from the payment, shrunk on a sell-out, refund includes the rest", () => {
  for (const bps of [0, 30, 100]) {
    for (const pay of [1n, 99n, 1_000_000_000n, 7_777_777_777n, 50_000_000_000_000n]) {
      const want = suiModuleBuy(fresh(), 120n, pay, bps);
      const q = S.withSuiAppFee(pay, bps, (t) => S.localQuoteBuy(fresh(), 120n, t));
      assert.equal(q.tokensOut, want.tokens, `${bps}/${pay}`);
      assert.equal(q.appFee ?? 0n, want.app);
      assert.equal(q.refund, want.refund);
      assert.equal(S.quotedSpend(q), want.spent, "quotedSpend includes the app fee");
      assert.equal(S.quotedSpend(q) + q.refund, pay);
    }
  }
  // The sell-out buy: part of the app fee comes back.
  const q = S.withSuiAppFee(50_000_000_000_000n, 100, (t) => S.localQuoteBuy(fresh(), 120n, t));
  assert.ok(q.graduates && q.refund > 0n && q.appFee < (50_000_000_000_000n * 100n) / B);
  // Sell: from the proceeds; suiOut is what the seller receives.
  const s = S.withSuiSellAppFee({ amount: 5n, suiOut: 1_000_000_007n, fee: 9n }, 30);
  assert.deepEqual([s.suiOut, s.appFee, s.appFeeBps], [1_000_000_007n - 3_000_000n, 3_000_000n, 30]);
  assert.throws(() => S.withSuiAppFee(1n, 101, () => null), /0-1%/);
});

test("Sui suiLegAppFee recovers each leg's app fee from what it spent (the bulk-buy line)", () => {
  for (const bps of [1, 30, 100]) {
    for (let i = 1; i < 400; i++) {
      const pay = BigInt(i) * 12_345_679n + BigInt(i % 7);
      const appMax = (pay * BigInt(bps)) / B;
      for (const used of [pay - appMax, (pay - appMax) / 2n + 1n, 1_000n + BigInt(i)]) {
        const app = S.suiAppFeeOnSpend(used, appMax, bps);
        assert.equal(S.suiLegAppFee(pay, used + app, bps), app, `${bps} ${pay} ${used}`);
      }
    }
  }
});

test("Sui PTBs: single trades call the app-fee entries with the quoted rate; older packages refuse a rate", () => {
  const buy = S.buildBuyTx(CFG_NEW, { coinType: COIN, sender: SENDER, market: MK, payment: 1_000_000_000n, minTokensOut: 5n, maxSuiIn: 1_000_000_000n, appFeeBps: 30 }).getData();
  assert.deepEqual(calls(buy), ["buy_with_clock_and_app_fee"]);
  const mc = buy.commands.find((c) => c.MoveCall).MoveCall;
  assert.equal(u64In(buy, mc.arguments[4]), 30n, "app_fee_bps is the 5th argument, before the clock");
  const plain = S.buildBuyTx(CFG_OLD, { coinType: COIN, sender: SENDER, market: MK, payment: 1_000_000_000n, minTokensOut: 5n, maxSuiIn: 1_000_000_000n }).getData();
  assert.deepEqual(calls(plain), ["buy_with_clock"]);
  assert.throws(() => S.buildBuyTx(CFG_OLD, { coinType: COIN, sender: SENDER, market: MK, payment: 9n, minTokensOut: 1n, maxSuiIn: 9n, appFeeBps: 30 }), /cannot take the app fee/);
  assert.throws(() => S.buildBuyTx(CFG_NEW, { coinType: COIN, sender: SENDER, market: MK, payment: 9n, minTokensOut: 1n, maxSuiIn: 9n, appFeeBps: 101 }), /0-1%/);
  const coins = [{ objectId: normalizeSuiAddress(`0x${"c1".repeat(32)}`), version: "3", digest: "11111111111111111111111111111111", balance: 10n }];
  const sell = S.buildSellTxFromCoins(CFG_NEW, { coinType: COIN, sender: SENDER, market: MK, amount: 10n, minSuiOut: 4n, appFeeBps: 100 }, coins).getData();
  assert.deepEqual(calls(sell), ["sell_with_app_fee"]);
});

test("Sui bundles with the app-fee entries: every leg calls the entry, NO separate fee transfer, plan fee inside the payments", () => {
  const legs = Array.from({ length: 3 }, (_, i) => ({ recipient: normalizeSuiAddress(`0x${(i + 1).toString(16).padStart(64, "a")}`), payment: 1_000_000_000n, minTokensOut: 5n, maxSuiIn: 1_000_000_000n }));
  const data = S.buildBulkBuyTx(CFG_NEW, { coinType: COIN, sender: SENDER, market: MK, legs, appFeeTo: null, appFeeBps: 30 }).getData();
  assert.deepEqual(calls(data), ["buy_with_clock_and_app_fee", "buy_with_clock_and_app_fee", "buy_with_clock_and_app_fee"]);
  assert.equal(data.commands.filter((c) => c.TransferObjects).length, 3, "only the tokens to each recipient");
  // The launch plan: opening buy + legs carry the fee inside, nothing on top.
  const lp = { feeBps: 120n, virtualNative: 4_200_000_000_000n, virtualToken: 1_073_000_000_000_000n, curveSupply: 793_100_000_000_000n };
  const plan = S.suiLaunchPlan(lp, 10_000_000_000n, legs.map((l) => ({ recipient: l.recipient, payment: l.payment })), 30);
  assert.equal(plan.bundleAppFee, 0n);
  assert.equal(plan.appFeeInside, 30_000_000n + 3n * 3_000_000n);
  assert.equal(plan.totalSpend, plan.totalPayment, "no sell-out: every payment is spent, app fee included");
  const old = S.suiLaunchPlan(lp, 10_000_000_000n, legs.map((l) => ({ recipient: l.recipient, payment: l.payment })));
  assert.equal(old.appFeeInside, 0n);
  assert.ok(old.bundleAppFee > 0n, "older packages: on top of the legs");
  // The create PTB with the entries: the opening buy and every leg call buy_with_app_fee (no clock: no custom launch).
  const create = S.buildCreateMarketTx(CFG_NEW, {
    coinType: COIN, sender: SENDER, launchpad: { objectId: CFG_NEW.launchpadObject, initialSharedVersion: "3" },
    pending: { objectId: normalizeSuiAddress(`0x${"9a".repeat(32)}`), version: "4", digest: "11111111111111111111111111111111" },
    register: null, maxCreateFee: 0n, initialBuy: plan.opening.payment, minTokensOut: plan.opening.tokensOut, maxSuiIn: S.quotedSpend(plan.opening),
    bundle: plan.legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: l.tokensOut, maxSuiIn: S.quotedSpend(l) })),
    appFeeTo: null, appFeeBps: 30,
  }).getData();
  assert.deepEqual(calls(create), ["create", "buy_with_app_fee", "buy_with_app_fee", "buy_with_app_fee", "buy_with_app_fee", "share_market"]);
});

test("Aptos: the app fee replay (buy from native_in, shrink on sell-out), payloads and bundle_buy_app", () => {
  // aptosBuyAppFee = min(floor(in x bps / 1e4), floor(used x bps / (1e4 - bps))).
  assert.equal(A.aptosBuyAppFee(100_000_000n, 99_700_000n, 30), 300_000n);
  assert.equal(A.aptosBuyAppFee(100_000_000n, 50_000_000n, 30), 150_451n);
  assert.equal(A.aptosBuyAppFee(99n, 98n, 100), 0n);
  const cfg = { rpcUrl: "x", moduleAddress: `0x${"ab".repeat(32)}`, module: "launchpad", decimals: 6, nativeDecimals: 8, abi: "v3", appFeeEntry: true };
  const buy = A.aptosCalls.buyApp(cfg, "0x1", 100n, 5n, 30);
  assert.match(buy.function, /::launchpad::buy_app$/);
  assert.deepEqual(buy.functionArguments, ["0x1", "100", "5", "30"]);
  assert.match(A.aptosCalls.sellApp(cfg, "0x1", 100n, 5n, 30).function, /::sell_app$/);
  assert.throws(() => A.aptosCalls.buyApp({ ...cfg, appFeeEntry: false }, "0x1", 100n, 5n, 30), /cannot take the app fee/);
  assert.throws(() => A.aptosCalls.buyApp(cfg, "0x1", 100n, 5n, 101), /0-1%/);
  const v3 = { name: "Share Cat", symbol: "SCAT", iconUri: "https://pad.fun/i/s.png", projectUri: "", virtualNative: 0n, antiSnipeBps: 0n, antiSnipeSecs: 0n, allowlist: [], allowlistSecs: 0n, maxBuyBps: 0n, maxBuySecs: 0n, initialBuy: 100_000_000n, minTokensOut: 1n, bundle: [], maxCreateFee: 0n };
  const c = A.aptosCalls.createV3App(cfg, v3, 30);
  assert.match(c.function, /::create_v3_app$/);
  assert.equal(c.functionArguments.length, A.aptosCalls.createV3(cfg, v3).functionArguments.length + 1);
  assert.equal(c.functionArguments.at(-1), "30");
  const legs = [{ recipient: "0x" + "1".padStart(64, "0"), octas: 100_000_000n, minTokensOut: 1n }];
  const bb = AB.aptosBundleBuyCall(cfg, "0x1", legs, 200, 30);
  assert.match(bb.function, /::bundle_buy_app$/);
  assert.equal(bb.functionArguments.at(-1), "30");
  assert.match(AB.aptosBundleBuyCall(cfg, "0x1", legs).function, /::bundle_buy$/);
  // Replay: each leg trades in - floor(in x bps / 1e4) and pays the fee on what it took.
  const live = { graduated: false, vN: 550_000_000_000n, vT: 1_073_000_000_000_000n, realN: 0n, realT: 793_100_000_000_000n, poolNative: 0n, poolTokens: 0n, feeBps: 120n, graduationFee: 16_000_000_000n, poolSupply: 206_900_000_000_000n, creator: "0x0" };
  const plain = AB.aptosReplayBuys(live, 0n, [99_700_000n]).legs[0];
  const withFee = AB.aptosReplayBuys(live, 0n, [100_000_000n], 30).legs[0];
  assert.equal(withFee.tokensOut, plain.tokensOut);
  assert.equal(withFee.appFee, 300_000n);
  assert.equal(withFee.grossUsed, 100_000_000n);
  const plan = A.aptosLaunchPlan({ fee_bps: "120", virtual_native: "550000000000", virtual_token: "1073000000000000", curve_supply: "793100000000000" }, 100_000_000n, [{ recipient: "0x2", octas: 200_000_000n }], 0n, 30);
  assert.equal(plan.opening.appFee, 300_000n);
  assert.equal(plan.legs[0].appFee, 600_000n);
  assert.equal(plan.totalGross, 300_000_000n);
});

test("disclosure lines: the app fee and the platform share of creator fees", () => {
  assert.equal(D.moveAppFeeLabel(30), "App fee 0.3%");
  assert.equal(D.moveShareDisclosure(2500n), "The platform keeps 25% of creator fees (owner-adjustable up to 50%); the creator gets the rest.");
  assert.equal(D.moveShareDisclosure(0), "The platform keeps 0% of creator fees (owner-adjustable up to 50%); the creator gets the rest.");
  assert.match(D.moveShareDisclosure(null), /at most 50%/);
  for (const f of ["SuiCreate.tsx", "AptosCreate.tsx"]) {
    const src = read(`../components/move/${f}`);
    assert.match(src, /data-disclosure="platform-share">\{moveShareDisclosure\(share\)\}/, f);
    assert.match(src, /moveAppFeeLabel\(/, f);
  }
  // The trade panels: the app fee is its own part of TradeSummary's Fees line (the quote's rate and
  // amount), and the live platform share of creator fees is listed in the breakdown.
  for (const f of ["SuiTrade.tsx", "AptosTrade.tsx"]) {
    const src = read(`../components/move/${f}`);
    assert.match(src, /\.\.\.\(priced\.appFeeBps \? \[\{ label: "App fee", bps: priced\.appFeeBps, amount: /, f);
    assert.match(src, /\{ label: "Platform share of creator fee", value: share === null \? "up to 50%" : `\$\{bpsPct\(Number\(share\)\)\}%` \}/, f);
  }
});

test("the platform's supply cut (0.5% default, paid at launch): the web prices a launch on the same scaled curve as create_internal", () => {
  // contracts/sui supply_cut_tests + aptos supply_cut_tests at 50 bps: 789,134,500,000,000 curve,
  // 205,865,500,000,000 pool, 1,067,635,000,000,000 virtual tokens, 5,000,000,000,000 to the platform.
  const half = S.suiLaunchSplit({ virtualToken: 1_073_000_000_000_000n, curveSupply: 793_100_000_000_000n }, 50n);
  assert.deepEqual([half.virtualToken, half.curveSupply, half.poolSupply, half.supplyCut], [1_067_635_000_000_000n, 789_134_500_000_000n, 205_865_500_000_000n, 5_000_000_000_000n]);
  const aptHalf = A.aptosLaunchSplit({ virtual_token: "1073000000000000", curve_supply: "793100000000000", pool_supply: "206900000000000", supply_cut_bps: "50" });
  assert.deepEqual([aptHalf.virtual_token, aptHalf.curve_supply, aptHalf.pool_supply, aptHalf.supply_cut], ["1067635000000000", "789134500000000", "205865500000000", "5000000000000"]);
  // At the 1% cap: 785,169,000,000,000 curve, 204,831,000,000,000 pool, 1,062,270,000,000,000 virtual
  // tokens, 10,000,000,000,000 to the platform.
  const sui = S.suiLaunchSplit({ virtualToken: 1_073_000_000_000_000n, curveSupply: 793_100_000_000_000n }, 100n);
  assert.deepEqual([sui.virtualToken, sui.curveSupply, sui.poolSupply, sui.supplyCut], [1_062_270_000_000_000n, 785_169_000_000_000n, 204_831_000_000_000n, 10_000_000_000_000n]);
  const same = S.suiLaunchSplit({ virtualToken: 7n, curveSupply: 3n }, 0n);
  assert.deepEqual([same.virtualToken, same.curveSupply], [7n, 3n]);
  assert.throws(() => S.suiLaunchSplit({ virtualToken: 7n, curveSupply: 3n }, 101n), /0-1%/);
  const apt = A.aptosLaunchSplit({ virtual_token: "1073000000000000", curve_supply: "793100000000000", pool_supply: "206900000000000", supply_cut_bps: "100" });
  assert.deepEqual([apt.virtual_token, apt.curve_supply, apt.pool_supply, apt.supply_cut], ["1062270000000000", "785169000000000", "204831000000000", "10000000000000"]);
  const old = A.aptosLaunchSplit({ virtual_token: "1", curve_supply: "1" });
  assert.equal(old.supply_cut, "0", "a module without the cut keeps its config");
  const D2 = D.moveSupplyCutDisclosure(50);
  assert.match(D2, /^At launch, 0\.5% of the token supply goes to the platform in the launch transaction/);
  assert.match(D2, /counts it as already sold, so the platform can sell it back/);
  assert.match(D2, /never pays out more than the curve holds/);
  assert.doesNotMatch(D2, /held|until the token graduates/);
  for (const f of ["SuiCreate.tsx", "AptosCreate.tsx"]) assert.match(read(`../components/move/${f}`), /data-disclosure="supply-cut"/, f);
});
