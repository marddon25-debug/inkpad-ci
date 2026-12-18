#!/usr/bin/env node
// SUI 200-WALLET BUNDLES: the measured capacity, the fewest-commands PTB layout (one SplitCoins for
// every payment, buy + transfer per leg, one MergeCoins of the refunds) at launch and for a post-launch
// bulk buy on the shared market, the bulk quote parser and the signed per-leg bounds.
// Measured on a private localnet (protocol 133; testnet 139 / mainnet 138 carry the same limits):
// 200 legs = 405 commands / 39 KB at launch, 402 commands / 41 KB post-launch; the command cap (1,024)
// binds at 508 legs. Offline: no node, wallet or network.
import assert from "node:assert/strict";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import { CFG, COIN, MARKET, MARKET_ISV, SENDER, lib as L } from "./helpers/sui-launchpad-fixture.mjs";
import { MAX_BUNDLE_WALLETS, planBundle, maxBuyProblem } from "../lib/bundle/plan.ts";

const CALL = `0x0${"c".repeat(63)}`;
const CFG3 = { ...CFG, callPackageId: CALL };
const MK = { objectId: MARKET, initialSharedVersion: MARKET_ISV };
const LP = { feeBps: 100n, virtualNative: 4_200_000_000_000n, virtualToken: 1_073_000_000_000_000n, curveSupply: 793_100_000_000_000n };
const addr = (i) => normalizeSuiAddress(`0x${(i + 1).toString(16).padStart(64, "a")}`);
const kinds = (data) => data.commands.map((c) => (c.MoveCall ? c.MoveCall.function : c.$kind));
const coinBcs = (v) => bcs.struct("Coin", { id: bcs.Address, balance: bcs.struct("Balance", { value: bcs.u64() }) }).serialize({ id: normalizeSuiAddress("0x1"), balance: { value: v } }).toBytes();
const u64 = (v) => bcs.u64().serialize(v).toBytes();

test("capacity: 200 wallets at launch AND per post-launch transaction, so a 200-wallet bundle is ONE transaction", () => {
  assert.deepEqual({ ...L.SUI_BUNDLE_CAPACITY }, { atLaunch: 200, perChunk: 200 });
  assert.equal(L.SUI_MAX_BUNDLE, MAX_BUNDLE_WALLETS);
  assert.deepEqual(planBundle(200, L.SUI_BUNDLE_CAPACITY).chunks, []);
  assert.equal(planBundle(200, L.SUI_BUNDLE_CAPACITY).launch.length, 200);
  assert.deepEqual(planBundle(200, { atLaunch: 0, perChunk: L.SUI_BUNDLE_CAPACITY.perChunk }).chunks.map((c) => c.length), [200]);
});

test("launch PTB with 200 legs: 2 commands per leg + one SplitCoins + one MergeCoins, inside the protocol limits", async () => {
  const plan = L.suiLaunchPlan(LP, 1_000_000_000n, Array.from({ length: 200 }, (_, i) => ({ recipient: addr(i), payment: 1_000_000_000n })));
  const tx = L.buildCreateMarketTx(CFG, {
    coinType: COIN, sender: SENDER, launchpad: { objectId: CFG.launchpadObject, initialSharedVersion: "1" },
    pending: { objectId: `0x${"22".repeat(32)}`, version: "7", digest: "5jVdQTMrcuC1b9cXGd7RAhS2WCs3bmm96R5dAUVFHtDw" }, register: null, maxCreateFee: 0n,
    initialBuy: plan.opening.payment, minTokensOut: plan.opening.tokensOut, maxSuiIn: L.quotedSpend(plan.opening),
    bundle: plan.legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: l.tokensOut, maxSuiIn: L.quotedSpend(l) })),
  });
  const data = tx.getData();
  // create + opening (4) + SplitCoins + 200 x (buy + transfer) + MergeCoins + share
  assert.equal(data.commands.length, 1 + 4 + 1 + 400 + 1 + 1);
  assert.ok(data.commands.length <= 1024);
  const split = data.commands[5].SplitCoins;
  assert.equal(split.amounts.length, 200);
  assert.ok(split.amounts.length < 512, "max_arguments");
  assert.equal(data.commands.at(-2).MergeCoins.sources.length, 200);
  const kind = await tx.build({ onlyTransactionKind: true });
  assert.ok(kind.length < 128 * 1024, `tx size ${kind.length}`);
  // Exact legs, in order: each recipient its own transfer of its own buy's tokens.
  for (let i = 0; i < 200; i += 37) {
    const tr = data.commands[7 + 2 * i].TransferObjects;
    assert.deepEqual(tr.objects, [{ $kind: "NestedResult", NestedResult: [6 + 2 * i, 0] }]);
  }
});

test("bulk buy PTB (shared market): same layout, buy_with_clock on the call package, optional burn; 201 legs refused", () => {
  const legs = Array.from({ length: 200 }, (_, i) => ({ recipient: addr(i), payment: 10_000_000n, minTokensOut: 5n, maxSuiIn: 10_000_000n }));
  const data = L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs, burnRemainder: { objectId: `0x${"33".repeat(32)}`, initialSharedVersion: "9" } }).getData();
  assert.equal(data.commands.length, 1 + 400 + 1 + 1);
  assert.deepEqual(kinds(data).slice(0, 5), ["SplitCoins", "buy_with_clock", "TransferObjects", "buy_with_clock", "TransferObjects"]);
  assert.deepEqual(kinds(data).slice(-2), ["MergeCoins", "burn_remainder"]);
  for (const c of data.commands) if (c.MoveCall) assert.equal(c.MoveCall.package, normalizeSuiAddress(CALL));
  const shared = data.inputs.filter((i) => i.Object?.SharedObject);
  assert.equal(shared.find((i) => normalizeSuiAddress(i.Object.SharedObject.objectId) === normalizeSuiAddress(MARKET)).Object.SharedObject.mutable, true);
  // Without the upgraded package (release 2), plain buy.
  assert.equal(kinds(L.buildBulkBuyTx(CFG, { coinType: COIN, sender: SENDER, market: MK, legs: legs.slice(0, 1) }).getData())[1], "buy");
  assert.throws(() => L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: [...legs, legs[0]] }), /At most 200/);
  assert.throws(() => L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: [{ ...legs[0], minTokensOut: 0n }] }), /minimum/);
  assert.throws(() => L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: [{ ...legs[0], maxSuiIn: legs[0].payment + 1n }] }), /spend limit/);
  assert.throws(() => L.buildBulkBuyTx(CFG3, { coinType: COIN, sender: SENDER, market: MK, legs: [] }), /at least one/);
});

test("bulk quote: buy_terms first, then each leg's returned coins; the leg that completes the curve graduates", () => {
  const market = { id: MARKET, initialSharedVersion: MARKET_ISV, coinType: COIN, graduated: false, realT: 100n };
  const legs = [{ recipient: addr(0), payment: 1_000n }, { recipient: addr(1), payment: 2_000n }, { recipient: addr(2), payment: 3_000n }];
  const tx = L.bulkQuoteTx(CFG3, market, SENDER, legs).getData();
  assert.deepEqual(kinds(tx), ["buy_terms", "SplitCoins", "buy_with_clock", "TransferObjects", "buy_with_clock", "TransferObjects", "buy_with_clock", "TransferObjects", "MergeCoins"]);
  // results: terms, split, (buy, transfer) x3, merge
  const results = [
    [u64(500n), bcs.bool().serialize(true).toBytes(), u64(1_000_000n)], [],
    [coinBcs(40n), coinBcs(0n)], [], [coinBcs(60n), coinBcs(500n)], [], [coinBcs(30n), coinBcs(0n)], [], [],
  ];
  const q = L.parseBulkQuote(CFG3, market, legs, results);
  assert.deepEqual(q.terms, { premiumBps: 500n, allowed: true, cap: 1_000_000n });
  assert.deepEqual(q.legs.map((l) => [l.tokensOut, l.refund, l.spend, l.graduates]), [[40n, 0n, 1_000n, false], [60n, 500n, 1_500n, true], [30n, 0n, 3_000n, false]]);
  assert.equal(q.totalTokens, 130n);
  assert.equal(q.totalSpend, 5_500n);
  assert.equal(q.graduates, true);
  // No cap (u64::MAX = creator / no window) reads as null; release 2 has no buy_terms.
  const U = (1n << 64n) - 1n;
  assert.equal(L.parseBulkQuote(CFG3, market, legs.slice(0, 1), [[u64(0n), bcs.bool().serialize(true).toBytes(), u64(U)], [], [coinBcs(1n), coinBcs(0n)]]).terms.cap, null);
  assert.equal(L.parseBulkQuote(CFG, market, legs.slice(0, 1), [[], [coinBcs(1n), coinBcs(0n)]]).terms, null);
});

test("signed bounds: min = quote - slippage per leg (never 0); the sell-out leg's spend is capped at its quoted spend + slippage", () => {
  const q = { legs: [
    { recipient: addr(0), payment: 1_000_000n, tokensOut: 10_000n, refund: 0n, spend: 1_000_000n, graduates: false },
    { recipient: addr(1), payment: 9_000_000n, tokensOut: 50_000n, refund: 4_000_000n, spend: 5_000_000n, graduates: true },
  ] };
  const s = L.suiBulkLegs(q, 100);
  assert.deepEqual(s.map((l) => [l.minTokensOut, l.maxSuiIn]), [[9_900n, 1_000_000n], [49_500n, 5_050_000n]]);
  assert.throws(() => L.suiBulkLegs({ legs: [{ ...q.legs[0], tokensOut: 1n }] }, 100), /too small/);
});

test("max-buy honesty: the cap counts the whole transaction (all recipients); the creator is exempt", () => {
  const perLeg = Array(200).fill(382_699_177_910n); // measured: 0.5 SUI legs on a 950 SUI curve, each far under a 2% cap
  const cap = 20_000_000_000_000n; // 2% of 1e15
  assert.ok(perLeg[0] < cap);
  assert.match(maxBuyProblem(perLeg, cap, false), /max-buy window is open/);
  assert.equal(maxBuyProblem(perLeg, cap, true), null);
  assert.equal(maxBuyProblem(perLeg, null, false), null);
});
