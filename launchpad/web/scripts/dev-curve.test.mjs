#!/usr/bin/env node
// lib/dev/curve.ts: the /dev page's curve preview. Checked against the Sui launchpad's own numbers
// (custom_curve_tests.move) so the preview and the chain agree, and - for the EVM pads - against
// the bigint transcription of Launchpad._curveBuy in lib/client/curveSim.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { suiCurve, evmCurve, solCurve, summary, afterBuys, spendToReach, nativeForUsd, parsePresets, upsertPreset, isEvmPreset, isSolanaPreset, MIN_START_LIQUIDITY_USD } from "../lib/dev/curve.ts";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const sim = await import("../lib/client/curveSim.ts");
const sol = await import("../lib/sol/padSol.ts");

const close = (a, b, rel = 1e-9) => assert.ok(Math.abs(a - b) <= Math.abs(b) * rel + 1e-9, `${a} vs ${b}`);

test("1 SUI at the 950 SUI floor buys what the contract test says", () => {
  const c = suiCurve(950);
  // 0.99 SUI net into vN=950: tokens = vT - k/(vN+net)
  const tokens = c.virtualToken - (c.virtualNative * c.virtualToken) / (c.virtualNative + 0.99);
  close(tokens, 1_117_014.900261, 1e-6); // custom_curve_tests BUY_1_SUI_AT_FLOOR (6 decimals)
});

test("graduation raise is ~2.83x the virtual SUI and backing is a fixed share", () => {
  const s = summary(suiCurve(950), 1.06);
  close(s.graduationRaiseNative, 950 * 793_100_000 / 279_900_000);
  assert.ok(s.graduationRaiseNative > 2_690 && s.graduationRaiseNative < 2_695);
  // The backing ratio does not depend on the virtual liquidity: thin curves are not "richer".
  close(s.graduationBacking, summary(suiCurve(5_000), 1.06).graduationBacking);
});

test("a $20 buy at the floor moves the price a few percent, never millions of x", () => {
  const p = afterBuys(suiCurve(nativeForUsd(MIN_START_LIQUIDITY_USD, 1.06)), 1.06, 20);
  assert.ok(p.multiple > 1.03 && p.multiple < 1.05, String(p.multiple));
  assert.ok(p.mcapUsd < 1_100);
});

test("spendToReach inverts afterBuys and is Infinity past sell-out", () => {
  const c = suiCurve(950);
  const target = summary(c, 1.06).startMcapUsd * 4;
  const spend = spendToReach(c, 1.06, target);
  close(afterBuys(c, 1.06, spend).mcapUsd, target, 1e-9);
  assert.equal(spendToReach(c, 1.06, 10_000_000), Infinity); // the curve graduates long before $10M
  assert.equal(spendToReach(c, 1.06, 1), 0);
});

test("afterBuys caps at sell-out", () => {
  const c = suiCurve(950);
  const p = afterBuys(c, 1.06, 1e9);
  assert.equal(p.graduated, true);
  close(p.realNative, summary(c, 1.06).graduationRaiseNative);
});

test("presets parse strictly and upsert by name", () => {
  const good = { name: "fast", chain: "sui", virtualNative: 950, antiSnipePct: 10, antiSnipeMinutes: 30, maxBuyPct: 1, maxBuyMinutes: 30, allowlist: "", allowlistMinutes: 0, openingBuy: "5" };
  assert.deepEqual(parsePresets(JSON.stringify([good, { name: 1 }, null, { ...good, virtualNative: -1 }])), [good]);
  assert.deepEqual(parsePresets("not json"), []);
  const list = upsertPreset(upsertPreset([], good), { ...good, virtualNative: 2000 });
  assert.equal(list.length, 1);
  assert.equal(list[0].virtualNative, 2000);
});

// ── EVM pads (Launchpad.launchCurve) ────────────────────────────────────────────────────────────

test("EVM: graduation raise is exactly 4x the virtual base - the pad's gradTarget", () => {
  for (const vb of [2, 0.4, 40_000, 123.456]) {
    const s = summary(evmCurve(vb, 0), 2_500);
    close(s.graduationRaiseNative, 4 * vb);
    close(s.startMcapUsd, vb * 2_500, 1e-12); // vT == total supply: the open FDV IS the virtual base
    close(s.graduationMcapUsd, 25 * vb * 2_500); // 5vb / 200M x 1e9
    close(s.graduationBacking, 4 / 25); // a fixed share, whatever the depth
  }
});

test("EVM: the default curve (2 base) reproduces the contract's 2 / 8", () => {
  const s = summary(evmCurve(2), 1);
  close(s.graduationRaiseNative, 8);
  assert.equal(evmCurve(2).feeBps, 100, "previews at the pad's 1% fee ceiling unless told the live fee");
});

test("EVM: the float preview agrees with the exact bigint curve (fee included)", () => {
  const E = 10n ** 18n;
  for (const [vbUnits, buyUnits, fee] of [[40_000, 1_000, 100], [2, 0.5, 100], [3.5, 1, 0], [500, 1_999, 50]]) {
    const vbWei = BigInt(Math.round(vbUnits * 1e9)) * 10n ** 9n;
    const buyWei = BigInt(Math.round(buyUnits * 1e9)) * 10n ** 9n;
    const exact = sim.simulateBundle([buyWei], fee, 0, vbWei);
    const p = afterBuys(evmCurve(vbUnits, fee), 1, buyUnits); // usd = 1: spentUsd is base units
    // price ratio after vs before, exact: endPrice / startPrice
    const exactMultiple = Number((exact.endPriceWei * 10n ** 12n) / exact.startPriceWei) / 1e12;
    close(p.multiple, exactMultiple, 1e-6);
    close(p.mcapUsd, Number(exact.endMcapWei) / Number(E), 1e-6);
    assert.equal(p.graduated, exact.filledCurve);
  }
});

test("EVM: a buy of the whole target (gross of fee) graduates, in both models", () => {
  const vb = 40_000;
  const gross = (4 * vb) / 0.99 + 1;
  assert.equal(afterBuys(evmCurve(vb), 1, gross).graduated, true);
  const vbWei = 40_000n * 10n ** 18n;
  const grossWei = (sim.gradTargetFor(vbWei) * 10000n) / 9900n + 10n ** 18n;
  assert.equal(sim.simulateBundle([grossWei], 100, 0, vbWei).filledCurve, true);
  assert.equal(spendToReach(evmCurve(vb), 1, 1e15), Infinity);
});

test("EVM: at a ~$1,000 floor a $20 buy moves the price a few percent", () => {
  const monUsd = 0.025;
  const p = afterBuys(evmCurve(nativeForUsd(MIN_START_LIQUIDITY_USD, monUsd)), monUsd, 20);
  assert.ok(p.multiple > 1.03 && p.multiple < 1.05, String(p.multiple));
  // ...where the 2-WMON default would be bought out entirely by the same $20.
  assert.equal(afterBuys(evmCurve(2), monUsd, 20).graduated, true);
});

test("EVM presets carry their own fields, and older presets still load", () => {
  const sui = { name: "s", chain: "sui", virtualNative: 950, antiSnipePct: 0, antiSnipeMinutes: 0, maxBuyPct: 0, maxBuyMinutes: 0, allowlist: "", allowlistMinutes: 0, openingBuy: "" };
  const evm = { ...sui, name: "e", chain: "bsc-mainnet", virtualNative: 2.5, virtualBaseWei: "2500000000000000000", taxPct: 1, lpMode: "burn", lockDays: 0 };
  assert.deepEqual(parsePresets(JSON.stringify([sui, evm])), [sui, evm]);
  assert.equal(isEvmPreset(sui), false);
  assert.equal(isEvmPreset(evm), true);
  for (const bad of [{ virtualBaseWei: "1.5" }, { virtualBaseWei: 7 }, { lpMode: "keep" }, { taxPct: -1 }, { lockDays: "90" }]) {
    assert.deepEqual(parsePresets(JSON.stringify([{ ...evm, ...bad }])), [], JSON.stringify(bad));
  }
});

// ── Solana program (contracts/solana/pad_launch): float preview vs the exact BigInt replay ──

test("Solana: the 9 SOL floor is about $1,000 and raises ~25.5 SOL to graduate", () => {
  const solUsd = 110; // the README's reference price
  assert.equal(nativeForUsd(MIN_START_LIQUIDITY_USD, solUsd), 10); // 9.09 -> 10 whole SOL
  assert.ok(9 * solUsd >= 990 && 9 * solUsd <= 1_000, "the program floor is ~$1,000 at $110/SOL");
  const s = summary(solCurve(9), solUsd);
  close(s.graduationRaiseNative, Number(sol.graduationRaise(sol.MIN_VIRTUAL_SOL)) / 1e9, 1e-9);
  assert.ok(s.graduationRaiseNative > 25.5 && s.graduationRaiseNative < 25.6, String(s.graduationRaiseNative));
  // Same backing share as Sui before the platform share; the 0.5% cut trims it by exactly 0.995.
  close(summary(solCurve(9, 100, 0), solUsd).graduationBacking, summary(suiCurve(950), 1).graduationBacking);
  close(s.graduationBacking, summary(suiCurve(950), 1).graduationBacking * 0.995);
  assert.deepEqual(solCurve(30), { virtualNative: 30, virtualToken: 1_067_635_000, curveSupply: 789_134_500, totalSupply: 1_000_000_000, feeBps: 100 }); // 0.5% platform share cut
});

test("Solana: afterBuys agrees with the exact lamport replay (fee included)", () => {
  for (const [vsSol, buySol, feeBps] of [[9, 0.1, 100], [9, 5, 100], [30, 12.5, 250], [5_000, 1_000, 500]]) {
    const exactMarket = sol.freshMarket({ virtualSol: BigInt(vsSol) * sol.LAMPORTS_PER_SOL, feeBps: BigInt(feeBps) });
    const q = sol.computeBuy(exactMarket, BigInt(Math.round(buySol * 1e9)), 0n);
    const after = sol.applyBuy(exactMarket, q).market;
    const p = afterBuys(solCurve(vsSol, feeBps), 1, buySol); // usd = 1: spentUsd is SOL
    const exactMultiple = (Number(after.vN) / Number(after.vT)) / (Number(exactMarket.vN) / Number(exactMarket.vT));
    close(p.multiple, exactMultiple, 1e-6);
    close(p.realNative, Number(after.realSol) / 1e9, 1e-6);
    close(p.mcapUsd, sol.priceSolPerToken(after) * 1e9, 1e-6);
    assert.equal(p.graduated, q.graduates);
  }
});

test("Solana: a buy past the raise graduates in both models", () => {
  const vs = 9;
  const raise = Number(sol.graduationRaise(9n * sol.LAMPORTS_PER_SOL)) / 1e9;
  const gross = raise / 0.99 + 0.01;
  assert.equal(afterBuys(solCurve(vs), 1, gross).graduated, true);
  const q = sol.computeBuy(sol.freshMarket({ virtualSol: 9n * sol.LAMPORTS_PER_SOL, feeBps: 100n }), BigInt(Math.round(gross * 1e9)), 0n);
  assert.equal(q.graduates, true);
  assert.equal(spendToReach(solCurve(vs), 110, 1e12), Infinity);
});

test("Solana: at the 9 SOL floor a $20 buy moves the price a few percent", () => {
  const p = afterBuys(solCurve(9), 110, 20);
  assert.ok(p.multiple > 1.03 && p.multiple < 1.05, String(p.multiple));
});

test("Solana presets carry exact lamports and stay off the Sui and EVM lists", () => {
  const p = { name: "sol", chain: "solana-devnet", virtualNative: 9.5, virtualSolLamports: "9500000000", antiSnipePct: 20, antiSnipeMinutes: 10, maxBuyPct: 1, maxBuyMinutes: 30, allowlist: "", allowlistMinutes: 0, openingBuy: "0.5" };
  assert.deepEqual(parsePresets(JSON.stringify([p])), [p]);
  assert.equal(isSolanaPreset(p), true);
  assert.equal(isEvmPreset(p), false);
  assert.equal(isSolanaPreset({ ...p, chain: "sui" }), false);
  for (const bad of [{ virtualSolLamports: "9.5" }, { virtualSolLamports: 9 }, { virtualSolLamports: "1".repeat(21) }]) {
    assert.deepEqual(parsePresets(JSON.stringify([{ ...p, ...bad }])), [], JSON.stringify(bad));
  }
});
