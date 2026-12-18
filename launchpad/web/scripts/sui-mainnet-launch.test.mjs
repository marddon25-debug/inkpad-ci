#!/usr/bin/env node
// SUI MAINNET LAUNCHES: the coin template RELINKED to a launchpad package other than the testnet one
// it was compiled against, and BUNDLED launch buys inside the creation PTB.
//
// The relink runs on the REAL wasm (the Node build of @mysten/move-bytecode-template, byte-identical
// in behaviour to the browser build: sui-launchpad-template.test.mjs). Package ids with a leading
// zero nibble are used on purpose: a mainnet package id is random and may start with 0x0.
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { fromBase64, normalizeSuiAddress, toBase64 } from "@mysten/sui/utils";
import * as nodeTemplate from "@mysten/move-bytecode-template";
import { ARCT2, CFG, COIN, SENDER, lib as L } from "./helpers/sui-launchpad-fixture.mjs";

const TESTNET_PKG = L.SUI_COIN_TEMPLATE.launchpadPackage;
// A leading-zero package id, given SHORT the way a careless caller might (and long, normalised).
const MAINNET_PKG_SHORT = "0xc90302d1a4b8e0f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2fe957";
const MAINNET_PKG = normalizeSuiAddress(MAINNET_PKG_SHORT);
const hex = (a) => normalizeSuiAddress(a).slice(2);
const meta = (o = {}) => ({ symbol: "PEPE", name: "Pepe Mainnet", description: "a test coin", iconUrl: "https://e.com/p.png", ...o });

test("relink: only the launchpad address in the pool moves; identifiers and constants are untouched", () => {
  assert.ok(MAINNET_PKG.startsWith("0x0c90"), "the fixture really has a leading zero nibble");
  const before = L.templateModuleBytes();
  const out = L.relinkSuiTemplate(nodeTemplate, before, TESTNET_PKG, MAINNET_PKG_SHORT);
  const a = nodeTemplate.deserialize(before);
  const b = nodeTemplate.deserialize(out);
  assert.deepEqual(b.identifiers, a.identifiers);
  assert.deepEqual(nodeTemplate.get_constants(out), nodeTemplate.get_constants(before), "the METADATA blob is byte-identical");
  assert.equal(b.address_identifiers.length, a.address_identifiers.length);
  assert.ok(!b.address_identifiers.includes(hex(TESTNET_PKG)), "the testnet package is gone");
  assert.equal(b.address_identifiers.filter((x) => x === hex(MAINNET_PKG)).length, 1, "the new package appears exactly once");
  a.address_identifiers.forEach((x, i) => { if (x !== hex(TESTNET_PKG)) assert.equal(b.address_identifiers[i], x, `pool entry ${i} untouched`); });
  // Every other part of the module is the same: only that pool entry differs.
  assert.deepEqual({ ...b, address_identifiers: null }, { ...a, address_identifiers: null });
  // The handle that calls launchpad::new_token now resolves to the new package.
  const lpHandle = b.module_handles.find((h) => b.identifiers[h.name] === "launchpad");
  assert.equal(b.address_identifiers[lpHandle.address], hex(MAINNET_PKG));
  // Relinking back restores the pinned bytes exactly (nothing else was rewritten).
  assert.equal(toBase64(L.relinkSuiTemplate(nodeTemplate, out, MAINNET_PKG, TESTNET_PKG)), toBase64(before));
});

test("relink: refuses what it cannot do safely", () => {
  const bytes = L.templateModuleBytes();
  assert.equal(L.relinkSuiTemplate(nodeTemplate, bytes, TESTNET_PKG, TESTNET_PKG), bytes, "same package: identity");
  assert.throws(() => L.relinkSuiTemplate(nodeTemplate, bytes, `0x${"ab".repeat(32)}`, MAINNET_PKG), /exactly once/, "a package the module does not link");
  assert.throws(() => L.relinkSuiTemplate(nodeTemplate, bytes, TESTNET_PKG, "0x2"), /system address/, "never onto 0x2 (already in the pool, and a system package)");
  assert.throws(() => L.relinkSuiTemplate(nodeTemplate, bytes, TESTNET_PKG, "0x0"), /system address/);
  assert.throws(() => L.relinkSuiTemplate(nodeTemplate, bytes, TESTNET_PKG, "nope"), /two Sui package ids/);
  const { serialize: _s, ...noSerialize } = nodeTemplate;
  assert.throws(() => L.relinkSuiTemplate(noSerialize, bytes, TESTNET_PKG, MAINNET_PKG), /cannot serialize/);
});

test("publish on another package: relinked module, dependencies [0x1, 0x2, package], metadata patched as on testnet", () => {
  const { tx, token } = L.publishTokenTx({ packageId: MAINNET_PKG_SHORT }, nodeTemplate, meta(), SENDER);
  const data = tx.getData();
  const publish = data.commands[0].Publish;
  assert.deepEqual(publish.dependencies, [normalizeSuiAddress("0x1"), normalizeSuiAddress("0x2"), MAINNET_PKG]);
  assert.equal(publish.modules[0], toBase64(token.bytes));
  assert.equal(data.commands[1].MoveCall.function, "make_immutable", "the coin package is made immutable in the same PTB");
  const pool = nodeTemplate.deserialize(token.bytes).address_identifiers;
  assert.ok(pool.includes(hex(MAINNET_PKG)) && !pool.includes(hex(TESTNET_PKG)));
  // The patched coin equals "patch the relinked template": relink and patch commute with nothing lost.
  const viaRelinked = L.patchTemplate(nodeTemplate, L.suiTemplateBytesFor({ packageId: MAINNET_PKG }, nodeTemplate), meta());
  assert.equal(toBase64(viaRelinked.bytes), toBase64(token.bytes));
  assert.deepEqual([token.moduleName, token.otwName], ["pepe", "PEPE"]);
  // The testnet package keeps the pinned bytes and dependencies exactly.
  const t = L.publishTokenTx(CFG, nodeTemplate, meta(), SENDER).tx.getData().commands[0].Publish;
  assert.deepEqual(t.dependencies, [...L.SUI_COIN_TEMPLATE.dependencies]);
  assert.equal(toBase64(L.suiTemplateBytesFor(CFG, nodeTemplate)), L.SUI_COIN_TEMPLATE.moduleBase64);
});

test("leading-zero package: types built and compared normalised (Market, PendingLaunch, Graduated)", () => {
  const cfg = { packageId: MAINNET_PKG_SHORT };
  assert.equal(L.suiGraduatedIn(cfg, { eventTypes: [`${MAINNET_PKG}::launchpad::Graduated`] }), true);
  assert.equal(L.suiGraduatedIn(cfg, { eventTypes: [`${MAINNET_PKG_SHORT}::launchpad::Graduated`] }), true, "short form as printed elsewhere");
  assert.equal(L.suiGraduatedIn({ packageId: MAINNET_PKG }, { eventTypes: [`${MAINNET_PKG_SHORT}::launchpad::Graduated`] }), true);
  const coin = `${MAINNET_PKG}::pepe::PEPE`;
  assert.equal(L.marketCoinType(cfg, `${MAINNET_PKG}::launchpad::Market<${coin}>`), coin);
  assert.equal(L.marketCoinType({ packageId: MAINNET_PKG }, `${MAINNET_PKG_SHORT}::launchpad::Market<${MAINNET_PKG_SHORT}::pepe::PEPE>`), coin);
});

// ── bundled launch buys ─────────────────────────────────────────────────────────────────────

const LP = { feeBps: 100n, virtualNative: 1_000_000_000_000n, virtualToken: 1_073_000_000_000_000n, curveSupply: 793_100_000_000_000n };
const R1 = `0x${"0a".repeat(32)}`;
const R2 = `0x0${"b".repeat(63)}`;
const kinds = (data) => data.commands.map((c) => (c.MoveCall ? `${c.MoveCall.module}::${c.MoveCall.function}` : c.$kind));
const u64At = (data, arg) => BigInt(bcs.u64().parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));
const addrAt = (data, arg) => normalizeSuiAddress(bcs.Address.parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));

test("plan: each leg is priced exactly on the state the previous buy left (no premium for the creator)", () => {
  const plan = L.suiLaunchPlan(LP, 5_000_000_000n, [{ recipient: R1, payment: 2_000_000_000n }, { recipient: R2, payment: 3_000_000_000n }]);
  // Replay by hand with the exact curve math: opening buy, then each leg on the new reserves.
  let s = { vN: LP.virtualNative, vT: LP.virtualToken, realN: 0n, realT: LP.curveSupply, graduated: false };
  for (const [q, pay] of [[plan.opening, 5_000_000_000n], [plan.legs[0], 2_000_000_000n], [plan.legs[1], 3_000_000_000n]]) {
    const want = L.localQuoteBuy(s, LP.feeBps, pay);
    assert.equal(q.tokensOut, want.tokensOut);
    assert.equal(q.fee, want.fee);
    assert.equal(q.suiIn, want.suiIn);
    s = { vN: s.vN + want.suiIn, vT: s.vT - want.tokensOut, realN: s.realN + want.suiIn, realT: s.realT - want.tokensOut, graduated: want.graduates };
  }
  assert.ok(plan.legs[1].tokensOut < plan.legs[0].tokensOut * 3n / 2n, "later legs pay a higher price");
  assert.equal(plan.legs[1].recipient, normalizeSuiAddress(R2));
  assert.equal(plan.totalPayment, 10_000_000_000n);
  assert.equal(plan.graduates, false);
  // The same plan without the opening buy starts the first leg at the opening price.
  const bare = L.suiLaunchPlan(LP, 0n, [{ recipient: R1, payment: 2_000_000_000n }]);
  assert.equal(bare.opening, null);
  assert.equal(bare.legs[0].tokensOut, L.suiOpeningBuy(LP, 2_000_000_000n).tokensOut);
});

test("plan: a leg that sells the curve out must be the LAST buy; anything after it is refused", () => {
  const sellOut = L.suiNativeToGraduate({ vN: LP.virtualNative, vT: LP.virtualToken, realN: 0n, realT: LP.curveSupply, graduated: false }, LP.feeBps);
  const last = L.suiLaunchPlan(LP, 1_000_000_000n, [{ recipient: R1, payment: sellOut * 2n }]);
  assert.equal(last.graduates, true);
  assert.equal(last.legs[0].graduates, true);
  assert.ok(last.legs[0].refund > 0n, "the unspent part of the leg comes back (merged into gas)");
  assert.equal(last.opening.tokensOut + last.legs[0].tokensOut, LP.curveSupply, "together they bought exactly the curve");
  assert.throws(() => L.suiLaunchPlan(LP, sellOut * 2n, [{ recipient: R1, payment: 1_000_000_000n }]), /after the curve sells out/);
  assert.throws(() => L.suiLaunchPlan(LP, 0n, [{ recipient: R1, payment: sellOut }, { recipient: R2, payment: 1n }]), /after the curve sells out/);
  assert.throws(() => L.suiLaunchPlan(LP, 0n, [{ recipient: "0x0", payment: 1_000_000_000n }]), /recipient/);
  assert.throws(() => L.suiLaunchPlan(LP, 0n, Array.from({ length: 201 }, () => ({ recipient: R1, payment: 1_000_000n }))), /At most 200/);
});

const base = {
  coinType: COIN, sender: SENDER,
  launchpad: { objectId: CFG.launchpadObject, initialSharedVersion: "1030585037" },
  pending: { objectId: `0x${"22".repeat(32)}`, version: "7", digest: "5jVdQTMrcuC1b9cXGd7RAhS2WCs3bmm96R5dAUVFHtDw" },
  register: null, maxCreateFee: 1_000_000n,
};

test("PTB: opening buy, then ONE SplitCoins for every leg -> per leg buy + transfer to the recipient -> ONE MergeCoins of the refunds, then share", () => {
  const plan = L.suiLaunchPlan(LP, 5_000_000_000n, [{ recipient: R1, payment: 2_000_000_000n }, { recipient: R2, payment: 3_000_000_000n }]);
  const p = {
    ...base, initialBuy: plan.opening.payment, minTokensOut: plan.opening.tokensOut, maxSuiIn: L.quotedSpend(plan.opening),
    bundle: plan.legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: l.tokensOut, maxSuiIn: L.quotedSpend(l) })),
  };
  const data = L.buildCreateMarketTx(CFG, p).getData();
  assert.deepEqual(kinds(data), [
    "launchpad::create",
    "SplitCoins", "launchpad::buy", "TransferObjects", "MergeCoins",
    "SplitCoins", "launchpad::buy", "TransferObjects", "launchpad::buy", "TransferObjects", "MergeCoins",
    "launchpad::share_market",
  ]);
  const split = data.commands[5].SplitCoins;
  assert.equal(split.coin.$kind, "GasCoin", "the creator pays every leg from gas");
  assert.equal(split.amounts.length, 2);
  for (const [i, leg] of plan.legs.entries()) {
    assert.equal(u64At(data, split.amounts[i]), leg.payment);
    const buy = data.commands[6 + 2 * i].MoveCall;
    assert.deepEqual(buy.arguments[0], { $kind: "NestedResult", NestedResult: [0, 0] }, "the unshared market from create");
    assert.deepEqual(buy.arguments[1], { $kind: "NestedResult", NestedResult: [5, i] });
    assert.equal(u64At(data, buy.arguments[2]), leg.tokensOut, "min = the exact quote");
    assert.equal(u64At(data, buy.arguments[3]), L.quotedSpend(leg));
    const tr = data.commands[7 + 2 * i].TransferObjects;
    assert.deepEqual(tr.objects, [{ $kind: "NestedResult", NestedResult: [6 + 2 * i, 0] }], "only the tokens go to the recipient");
    assert.equal(addrAt(data, tr.address), leg.recipient);
  }
  const merge = data.commands[10].MergeCoins;
  assert.equal(merge.destination.$kind, "GasCoin");
  assert.deepEqual(merge.sources, [{ $kind: "NestedResult", NestedResult: [6, 1] }, { $kind: "NestedResult", NestedResult: [8, 1] }], "every refund returns to the creator's gas");
  assert.deepEqual(data.commands.at(-1).MoveCall.arguments, [{ $kind: "NestedResult", NestedResult: [0, 0] }]);
});

test("PTB: custom/rules markets bundle through buy_with_clock on the call package; a graduating last leg burns the remainder", () => {
  const CALL = `0x0${"c".repeat(63)}`;
  const launch = L.suiCustomLaunchAbs({ virtualNative: 950_000_000_000n, antiSnipeBps: 1000n, antiSnipeDurationMs: 60_000n, allowlist: [], allowlistWindowMs: 0n, maxBuyBps: 100n, maxBuyWindowMs: 60_000n }, 1_000n);
  const lp = { ...LP, virtualNative: 950_000_000_000n };
  const sellOut = L.suiNativeToGraduate({ vN: lp.virtualNative, vT: lp.virtualToken, realN: 0n, realT: lp.curveSupply, graduated: false }, lp.feeBps);
  const plan = L.suiLaunchPlan(lp, 0n, [{ recipient: R1, payment: 1_000_000_000n }, { recipient: R2, payment: sellOut }]);
  const CUR = { objectId: ARCT2.currency, initialSharedVersion: "1030585041" };
  const data = L.buildCreateMarketTx(CFG, {
    ...base, initialBuy: 0n, minTokensOut: 0n, maxSuiIn: 0n, burnRemainder: CUR,
    custom: { callPackageId: CALL, launch },
    bundle: plan.legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: l.tokensOut, maxSuiIn: L.quotedSpend(l) })),
  }).getData();
  assert.deepEqual(kinds(data), [
    "launchpad::create_custom",
    "SplitCoins", "launchpad::buy_with_clock", "TransferObjects", "launchpad::buy_with_clock", "TransferObjects", "MergeCoins",
    "launchpad::burn_remainder", "launchpad::share_market",
  ]);
  // One PTB links ONE package version (InvalidLinkage otherwise): every launchpad call targets CALL.
  for (const c of data.commands) if (c.MoveCall && c.MoveCall.module === "launchpad") assert.equal(c.MoveCall.package, normalizeSuiAddress(CALL));
});

test("PTB: bad legs are refused before anything is built", () => {
  const leg = { recipient: R1, payment: 1_000_000_000n, minTokensOut: 1n, maxSuiIn: 1_000_000_000n };
  const p = { ...base, initialBuy: 0n, minTokensOut: 0n, maxSuiIn: 0n };
  assert.throws(() => L.buildCreateMarketTx(CFG, { ...p, bundle: [{ ...leg, minTokensOut: 0n }] }), /minimum/);
  assert.throws(() => L.buildCreateMarketTx(CFG, { ...p, bundle: [{ ...leg, maxSuiIn: leg.payment + 1n }] }), /spend limit/);
  assert.throws(() => L.buildCreateMarketTx(CFG, { ...p, bundle: [{ ...leg, recipient: "bob" }] }), /recipient/);
  assert.throws(() => L.buildCreateMarketTx(CFG, { ...p, bundle: Array.from({ length: 201 }, () => leg) }), /At most 200/);
  // Without a bundle the PTB is exactly what it was (the recorded e2e shape is pinned elsewhere).
  assert.deepEqual(kinds(L.buildCreateMarketTx(CFG, { ...p, bundle: [] }).getData()), ["launchpad::create", "launchpad::share_market"]);
});

test("the built PTB serialises (all bundle inputs are well-formed)", async () => {
  const plan = L.suiLaunchPlan(LP, 1_000_000_000n, [{ recipient: R1, payment: 2_000_000_000n }]);
  const tx = L.buildCreateMarketTx(CFG, {
    ...base, initialBuy: plan.opening.payment, minTokensOut: plan.opening.tokensOut, maxSuiIn: L.quotedSpend(plan.opening),
    bundle: plan.legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: l.tokensOut, maxSuiIn: L.quotedSpend(l) })),
  });
  const kind = await tx.build({ onlyTransactionKind: true });
  assert.ok(kind.length > 100);
  assert.ok(Transaction.fromKind(kind).getData().commands.length === 10);
});
