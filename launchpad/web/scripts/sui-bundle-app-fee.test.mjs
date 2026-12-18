#!/usr/bin/env node
// THE APP FEE ON SUI BUNDLES (lib/appFee.ts, 0.3%).
//
// A single buy/sell on the pad is a trade on the pad's own contract (protocol fee in-contract): no app
// fee. A BUNDLE pays it: the other wallets' legs at launch and a post-launch bulk buy carry exactly ONE
// extra SplitCoins(gas, [fee]) + TransferObjects(-> on-chain treasury) in the SAME PTB, of
// appFeeOf(sum of the legs' spend limits). A fee that rounds to 0 adds nothing, no recipient adds
// nothing (never a guessed address), and the "how much can the wallets get" budget never exceeds the
// balance with the fee on top. Offline: no node, wallet or network.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64, normalizeSuiAddress, toBase64 } from "@mysten/sui/utils";
import { ARCT2, CFG, COIN, CONSUMED_PENDING, MARKET, MARKET_ISV, SENDER, lib as L, replayFetch } from "./helpers/sui-launchpad-fixture.mjs";
import { APP_SWAP_FEE_BPS, appFeeOf, withAppFeeOnTop } from "../lib/appFee.ts";
import { evenSplit, randomSplit } from "../lib/bundle/plan.ts";

const CALL = `0x0${"c".repeat(63)}`;
const CFG3 = { ...CFG, callPackageId: CALL };
const MK = { objectId: MARKET, initialSharedVersion: MARKET_ISV };
const TREASURY = normalizeSuiAddress(`0x${"7e".repeat(32)}`);
const LP = { feeBps: 100n, virtualNative: 4_200_000_000_000n, virtualToken: 1_073_000_000_000_000n, curveSupply: 793_100_000_000_000n };
const addr = (i) => normalizeSuiAddress(`0x${(i + 1).toString(16).padStart(64, "a")}`);
const kinds = (data) => data.commands.map((c) => (c.MoveCall ? c.MoveCall.function : c.$kind));
const u64At = (data, arg) => BigInt(bcs.u64().parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));
const addrAt = (data, arg) => normalizeSuiAddress(bcs.Address.parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));
const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");

/** Every app-fee transfer in a PTB: a TransferObjects whose only object is the single result of a
 *  SplitCoins(gas, [one amount]), i.e. a coin split from gas and sent away whole. */
function feeTransfers(data) {
  const out = [];
  data.commands.forEach((c, i) => {
    const t = c.TransferObjects;
    if (!t || t.objects.length !== 1) return;
    const o = t.objects[0];
    const src = o.$kind === "NestedResult" ? o.NestedResult : o.$kind === "Result" ? [o.Result, 0] : null;
    if (!src) return;
    const split = data.commands[src[0]]?.SplitCoins;
    if (!split || split.coin.$kind !== "GasCoin" || split.amounts.length !== 1) return;
    out.push({ at: i, amount: u64At(data, split.amounts[0]), to: addrAt(data, t.address) });
  });
  return out;
}

const bulkLegs = (n, payment) => Array.from({ length: n }, (_, i) => ({ recipient: addr(i), payment, minTokensOut: 5n, maxSuiIn: payment }));

test("the rate is THE shared constant (0.3%), and the Sui fee is appFeeOf(sum of the legs' spend limits)", () => {
  assert.equal(APP_SWAP_FEE_BPS, 30);
  const legs = [{ maxSuiIn: 1_000_000_000n }, { maxSuiIn: 2_500_000_000n }, { maxSuiIn: 333n }];
  assert.equal(L.suiBundleAppFee(legs), appFeeOf(3_500_000_333n));
  assert.equal(L.suiBundleAppFee(legs), 10_500_000n);
  assert.equal(L.suiBundleAppFee([]), 0n);
  assert.equal(L.suiBundleAppFee([{ maxSuiIn: 333n }]), 0n, "dust rounds down to 0");
});

test("bulk buy PTB: exactly one fee transfer of appFeeOf(sum legs) to the treasury, after the legs, atomic", () => {
  const legs = bulkLegs(200, 10_000_000n);
  const data = L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs, appFeeTo: TREASURY, burnRemainder: { objectId: `0x${"33".repeat(32)}`, initialSharedVersion: "9" } }).getData();
  // SplitCoins + 200 x (buy + transfer) + MergeCoins + fee (SplitCoins + TransferObjects) + burn
  assert.equal(data.commands.length, 1 + 400 + 1 + 2 + 1);
  assert.ok(data.commands.length <= 1024);
  assert.deepEqual(kinds(data).slice(-4), ["MergeCoins", "SplitCoins", "TransferObjects", "burn_remainder"]);
  const fees = feeTransfers(data);
  assert.equal(fees.length, 1, "exactly one app-fee transfer");
  assert.equal(fees[0].amount, appFeeOf(200n * 10_000_000n));
  assert.equal(fees[0].amount, 6_000_000n);
  assert.equal(fees[0].to, TREASURY);
  // The legs themselves are untouched by the fee: every payment is still split whole for its buy.
  const pays = data.commands[0].SplitCoins.amounts;
  assert.equal(pays.length, 200);
  for (const a of pays) assert.equal(u64At(data, a), 10_000_000n);
});

test("bulk buy: the fee is on the legs' spend limits (a sell-out leg's refund is not charged)", () => {
  const legs = [
    { recipient: addr(0), payment: 4_000_000_000n, minTokensOut: 5n, maxSuiIn: 4_000_000_000n },
    { recipient: addr(1), payment: 9_000_000_000n, minTokensOut: 5n, maxSuiIn: 1_234_567_890n },
  ];
  const data = L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs, appFeeTo: TREASURY }).getData();
  const fees = feeTransfers(data);
  assert.equal(fees.length, 1);
  assert.equal(fees[0].amount, appFeeOf(5_234_567_890n));
  assert.ok(fees[0].amount < appFeeOf(13_000_000_000n));
});

test("bulk buy: no transfer when the fee rounds to 0, and none without a recipient (never a guessed address)", () => {
  const dust = bulkLegs(3, 1_000n); // floor(3,000 x 30 / 10,000) = 9 MIST
  assert.equal(L.suiBundleAppFee(dust), 9n);
  const tiny = bulkLegs(3, 100n); // floor(300 x 30 / 10,000) = 0
  assert.equal(L.suiBundleAppFee(tiny), 0n);
  const zero = L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: tiny, appFeeTo: TREASURY }).getData();
  assert.equal(feeTransfers(zero).length, 0);
  assert.equal(zero.commands.length, 1 + 6 + 1, "exactly the legs, nothing else");
  const none = L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: bulkLegs(3, 1_000_000_000n), appFeeTo: null }).getData();
  assert.equal(feeTransfers(none).length, 0);
  assert.throws(() => L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: bulkLegs(1, 1_000_000_000n), appFeeTo: "treasury" }), /app fee recipient/);
  assert.throws(() => L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: bulkLegs(1, 1_000_000_000n), appFeeTo: `0x${"0".repeat(64)}` }), /app fee recipient/);
});

test("the bulk quote simulation carries no fee (its command layout is what parseBulkQuote reads)", () => {
  const market = { id: MARKET, initialSharedVersion: MARKET_ISV, coinType: COIN, graduated: false, realT: 100n };
  const data = L.bulkQuoteTx(CFG3, market, SENDER, [{ recipient: addr(0), payment: 1_000_000_000n }]).getData();
  assert.equal(feeTransfers(data).length, 0);
});

test("launch PTB: the bundled legs pay the fee (plan.bundleAppFee), the creator's opening buy does not", () => {
  const plan = L.suiLaunchPlan(LP, 5_000_000_000n, Array.from({ length: 200 }, (_, i) => ({ recipient: addr(i), payment: 1_000_000_000n })));
  const legSpends = plan.legs.reduce((s, l) => s + L.quotedSpend(l), 0n);
  assert.equal(plan.bundleAppFee, appFeeOf(legSpends));
  assert.ok(plan.bundleAppFee > 0n);
  const base = {
    coinType: COIN, sender: SENDER, launchpad: { objectId: CFG.launchpadObject, initialSharedVersion: "1" },
    pending: { objectId: `0x${"22".repeat(32)}`, version: "7", digest: "5jVdQTMrcuC1b9cXGd7RAhS2WCs3bmm96R5dAUVFHtDw" }, register: null, maxCreateFee: 0n,
    initialBuy: plan.opening.payment, minTokensOut: plan.opening.tokensOut, maxSuiIn: L.quotedSpend(plan.opening),
    bundle: plan.legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: l.tokensOut, maxSuiIn: L.quotedSpend(l) })),
  };
  const data = L.buildCreateMarketTx(CFG, { ...base, appFeeTo: TREASURY }).getData();
  // create + opening (4) + SplitCoins + 200 x (buy + transfer) + MergeCoins + fee (2) + share
  assert.equal(data.commands.length, 1 + 4 + 1 + 400 + 1 + 2 + 1);
  assert.deepEqual(kinds(data).slice(-4), ["MergeCoins", "SplitCoins", "TransferObjects", "share_market"]);
  const fees = feeTransfers(data);
  assert.equal(fees.length, 1, "one fee transfer, and the opening buy's tokens transfer is not one");
  assert.equal(fees[0].amount, plan.bundleAppFee);
  assert.equal(fees[0].to, TREASURY);
  // Opening buy only (no bundle): no fee at all, whatever the recipient.
  const solo = L.buildCreateMarketTx(CFG, { ...base, bundle: [], appFeeTo: TREASURY }).getData();
  assert.equal(feeTransfers(solo).length, 0);
  assert.equal(L.suiLaunchPlan(LP, 5_000_000_000n).bundleAppFee, 0n);
});

// The recorded launch status of the e2e coin, rewritten as if its market did not exist yet and its
// PendingLaunch (owned by SENDER) were still waiting (as in sui-launchpad-ptb.test.mjs).
function waitingLaunch() {
  const Pending = bcs.struct("PendingLaunch", { id: bcs.Address, version: bcs.u64(), minted_epoch: bcs.u64(), tokens: bcs.struct("B", { value: bcs.u64() }), name: bcs.string(), symbol: bcs.string() });
  return replayFetch(undefined, {
    mutate: (body, res) => {
      if (!body.query.includes("waiting:address")) return res;
      res.data.markets.nodes = [];
      res.data.pending = {
        address: CONSUMED_PENDING, version: 1030585040, digest: "5jVdQTMrcuC1b9cXGd7RAhS2WCs3bmm96R5dAUVFHtDw",
        owner: { __typename: "AddressOwner", address: { address: SENDER } },
        asMoveObject: { contents: { type: { repr: `${CFG.packageId}::launchpad::PendingLaunch<${COIN}>` }, bcs: toBase64(Pending.serialize({ id: CONSUMED_PENDING, version: 1n, minted_epoch: 1234n, tokens: { value: L.SUI_TOTAL_SUPPLY }, name: ARCT2.name, symbol: ARCT2.symbol }).toBytes()) } },
      };
      return res;
    },
  });
}

test("createMarketTx sends the bundle's fee to the launchpad's LIVE on-chain treasury and returns it", async () => {
  const fetchImpl = waitingLaunch();
  const status = await L.suiLaunchStatus(CFG, { pendingLaunchId: CONSUMED_PENDING, coinType: COIN }, fetchImpl);
  const live = status.launchpad;
  const bundle = [{ recipient: addr(0), payment: 3_000_000n }, { recipient: addr(1), payment: 7_000_000n }];
  const out = await L.createMarketTx(CFG, { coinType: COIN, pendingLaunchId: CONSUMED_PENDING, sender: SENDER, initialBuy: 2_000_000n, maxCreateFee: live.createFee, shown: live, bundle }, fetchImpl);
  assert.equal(out.appFee, out.plan.bundleAppFee);
  assert.equal(out.appFee, appFeeOf(out.plan.legs.reduce((s, l) => s + L.quotedSpend(l), 0n)));
  const fees = feeTransfers(out.tx.getData());
  assert.equal(fees.length, 1);
  assert.equal(fees[0].amount, out.appFee);
  assert.equal(fees[0].to, live.treasury, "the treasury read from chain, never a configured guess");
  // No bundle: no fee.
  const solo = await L.createMarketTx(CFG, { coinType: COIN, pendingLaunchId: CONSUMED_PENDING, sender: SENDER, initialBuy: 2_000_000n, maxCreateFee: live.createFee, shown: live }, fetchImpl);
  assert.equal(solo.appFee, 0n);
  assert.equal(feeTransfers(solo.tx.getData()).length, 0);
});

test("budget: the wallets' total from suiBundleBudget, split any way, plus the fee never exceeds the balance", () => {
  const balances = [0n, 1n, 333n, 10_000n, 10_030n, 999_999_999n, 1_000_000_000n, 123_456_789_012n, 18_446_744_073_709_551_615n / 10_000n];
  for (const held of balances) {
    const room = L.suiBundleBudget(held);
    assert.ok(withAppFeeOnTop(room) <= held, `${held}`);
    for (const n of [1, 7, 200]) {
      const parts = evenSplit(room, n);
      const legs = parts.filter((p) => p > 0n).map((p, i) => ({ recipient: addr(i), payment: p, minTokensOut: 1n, maxSuiIn: p }));
      const total = legs.reduce((s, l) => s + l.payment, 0n);
      assert.ok(total + L.suiBundleAppFee(legs) <= held, `${held} / ${n}`);
    }
    if (room > 1_000n) {
      const parts = randomSplit(5, room / 10n, room / 5n, 42);
      const legs = parts.map((p, i) => ({ recipient: addr(i), payment: p, minTokensOut: 1n, maxSuiIn: p }));
      assert.ok(legs.reduce((s, l) => s + l.payment, 0n) + L.suiBundleAppFee(legs) <= held);
    }
    // And it wastes next to nothing: at most a few MIST of the balance are left unused.
    assert.ok(held - withAppFeeOnTop(room) <= 3n, `${held}: slack ${held - withAppFeeOnTop(room)}`);
  }
});

test("the Sui panels charge it, show it as its own line, and count it in what must be affordable", async () => {
  const bulk = await read("../components/move/SuiBulkBuy.tsx");
  const create = await read("../components/move/SuiCreate.tsx");
  const lib = await read("../lib/move/suiLaunchpad.ts");
  const trade = await read("../components/move/SuiTrade.tsx");
  // The rate comes from the shared constant, never a local number.
  assert.match(lib, /import \{ APP_SWAP_FEE_BPS, appFeeOf, maxSpendUnder \} from "\.\.\/appFee";/);
  assert.match(lib, /appFeeOf\(legs\.reduce\(\(s, l\) => s \+ l\.maxSuiIn, 0n\), APP_SWAP_FEE_BPS\)/);
  assert.match(create, /import \{ APP_SWAP_FEE_LABEL \} from "@\/lib\/appFee";/);
  assert.match(bulk, /import \{ APP_SWAP_FEE_BPS \} from "@\/lib\/appFee";/);
  // Bulk buy, older packages: fee to the market's live treasury, on top of the payments the gas coin
  // must cover. App-fee-entry packages (2026-10-17): the module takes it inside each leg (no
  // transfer, nothing on top), at the rate the bulk quote simulated.
  assert.match(bulk, /appFeeTo: cq\.appFeeBps \? null : fresh\.market\.treasury,/);
  assert.match(bulk, /appFeeBps: cq\.appFeeBps \?\? 0,/);
  assert.match(bulk, /spend: cq\.totalPayment \+ \(cq\.appFeeBps \? 0n : suiBundleAppFee\(legsSigned\)\)/);
  // Its own part of TradeSummary's Fees line: the quote's inside rate, else the live on-top rate,
  // with the exact amount the PTB carries; an unread amount makes the line "Unread".
  assert.match(bulk, /\{ label: "App fee", bps: appFee === null \? null : \(q\.appFeeBps \|\| APP_SWAP_FEE_BPS\), amount: /);
  // The on-chain fee is its own, separate parts (platform + creator, from the quote's market read).
  assert.match(bulk, /\{ label: "Creator fee", bps: onchain\.creatorBps \},\s*\{ label: "Platform fee", bps: onchain\.platformBps \},/);
  assert.match(bulk, /fees=\{feeParts\}/);
  // Launch: older packages pay it on the legs to the launchpad's live treasury (in the up-front
  // affordability check); app-fee-entry packages take it inside the opening buy and every leg.
  assert.match(lib, /appFeeTo: plan\.legs\.length && appFeeBps === 0 \? lp\.treasury : null,/);
  assert.match(lib, /const plan = suiLaunchPlan\(curve, p\.initialBuy, p\.bundle \?\? \[\], appFeeBps\);/);
  assert.match(create, /data-fee="app">\s*App fee \{APP_SWAP_FEE_LABEL\} on the bundled buys/);
  assert.match(create, /Your own opening buy pays no app fee\./);
  assert.match(create, /\{moveAppFeeLabel\(appBps\)\} on every buy \(your opening buy and the bundled buys\)/);
  // A single trade: the app fee rides inside the trade call at the quote's rate (0 on older packages).
  assert.match(trade, /appFeeBps: q\.appFeeBps \?\? 0 \}\);/);
  assert.match(trade, /appFeeBps: current\.sell!\.appFeeBps \?\? 0 \}\);/);
  assert.match(trade, /\{ label: "App fee", bps: priced\.appFeeBps, amount: sui\(priced\.appFee \?\? 0n\) \}/);
  for (const src of [bulk, create]) assert.doesNotMatch(src, /[–—]|Launchy/, "no en/em dashes, no Launchy");
});
