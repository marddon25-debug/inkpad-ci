// lib/starknet/curveQuote.ts: the trade panel's local quote is an exact port of the curve pad's
// quote_buy_exact_in / quote_sell (cairo/starkpad_curve/src/curve_pad.cairo:1241/1256, math in
// src/math.cairo). Pinned here against numbers the DEPLOYED mainnet class returned (2026-10-31, a
// launch simulated on mainnet state: create with a 20%/600 s anti-snipe premium, a 15,000 STRK buy,
// a third sold back), plus the rounding rules and the premium schedule from the Cairo source.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const Q = await import("../lib/starknet/curveQuote.ts");

const LAUNCHER = "0x6c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
const CREATED = 1793416490;
// get_launch + get_curve as the mainnet pad returned them for that launch
const S = Q.stateFromWire({
  virtualQuoteReserves: "56604326706705761929937", virtualTokenReserves: "928851256767468",
  realQuoteReserves: "7604326706705761929937", realTokenReserves: "648951256767468",
  complete: false, migrated: false, protocolFeeBps: 100, creatorFeeBps: 30,
  launchFeeBps: 2000, launchFeeWindow: 600, createdAt: CREATED, launcher: LAUNCHER,
});
const E18 = 10n ** 18n;
const buyRow = (b) => [b.tokens, b.curveCost, b.protocolFee, b.creatorFee, b.premiumFee, b.total].map(String);
const sellRow = (s) => [s.tokens, s.gross, s.protocolFee, s.creatorFee, s.net].map(String);

test("quote_buy_exact_in: field-for-field equal to the deployed pad (stranger, premium 2000 bps)", () => {
  assert.deepEqual(buyRow(Q.quoteBuyExactIn(S, 1n * E18, CREATED, "0x1234")), ["13527869905", "824402308309853268", "8244023083098533", "2473206924929560", "164880461661970654", "999999999979852015"]);
  assert.deepEqual(buyRow(Q.quoteBuyExactIn(S, 750n * E18, CREATED, "0x1234")), ["10036420133182", "618301731244806707385", "6183017312448067074", "1854905193734420123", "123660346248961341477", "749999999999950536059"]);
  assert.deepEqual(buyRow(Q.quoteBuyExactIn(S, 20_000n * E18, CREATED, "0x1234")), ["209528597874112", "16488046166529228173016", "164880461665292281731", "49464138499587684520", "3297609233305845634604", "19999999999999953773871"]);
});

test("quote_buy_exact_in: the launcher in the launch second pays no premium (curve_pad.cairo:1490)", () => {
  assert.deepEqual(buyRow(Q.quoteBuyExactIn(S, 750n * E18, CREATED, LAUNCHER)), ["11992360966198", "740375123395816311932", "7403751233958163120", "2221125370187448936", "0", "749999999999961923988"]);
  // one second later the launcher is a buyer like any other
  assert.ok(Q.quoteBuyExactIn(S, 750n * E18, CREATED + 1, LAUNCHER).premiumFee > 0n);
  // no wallet: a stranger's quote
  assert.deepEqual(Q.quoteBuyExactIn(S, 750n * E18, CREATED), Q.quoteBuyExactIn(S, 750n * E18, CREATED, "0x1234"));
});

test("quote_sell: field-for-field equal to the deployed pad", () => {
  assert.deepEqual(sellRow(Q.quoteSell(S, 216223114848n)), ["216223114848", "13173600518175574907", "131736005181755750", "39520801554526725", "13002343711439292432"]);
  assert.deepEqual(sellRow(Q.quoteSell(S, 10811155742439n)), ["10811155742439", "651253241137431664116", "6512532411374316642", "1953759723412294993", "642786949002645052481"]);
  assert.deepEqual(sellRow(Q.quoteSell(S, 108111557424399n)), ["108111557424399", "5901447798772433924818", "59014477987724339249", "17704343396317301775", "5824728977388392283794"]);
});

test("premium schedule: linear, floored, 0 at and after the window (math.cairo:169)", () => {
  assert.equal(Q.premiumBps(2000, 600, CREATED, CREATED), 2000);
  assert.equal(Q.premiumBps(2000, 600, CREATED, CREATED - 5), 2000); // a clock before the launch: elapsed 0
  assert.equal(Q.premiumBps(2000, 600, CREATED, CREATED + 1), 1996); // 2000 * 599 / 600 = 1996.67 -> 1996
  assert.equal(Q.premiumBps(2000, 600, CREATED, CREATED + 300), 1000);
  assert.equal(Q.premiumBps(2000, 600, CREATED, CREATED + 599), 3);
  assert.equal(Q.premiumBps(2000, 600, CREATED, CREATED + 600), 0);
  assert.equal(Q.premiumBps(0, 600, CREATED, CREATED), 0);
  assert.equal(Q.premiumBps(2000, 0, CREATED, CREATED), 0);
});

test("rounding: cost floor + 1, every fee leg ceil'd, exact-in keeps 4 raw units of headroom", () => {
  assert.equal(Q.fee(1n, 1), 1n); // ceil(1/10000)
  assert.equal(Q.fee(10_000n, 100), 100n);
  assert.equal(Q.fee(10_001n, 100), 101n);
  assert.equal(Q.buyCost(100n, 1000n, 10n), 2n); // 10*100/990 = 1 -> +1
  assert.equal(Q.exactInInput(4n, 130), 0n);
  assert.equal(Q.exactInInput(5n, 0), 1n);
  assert.throws(() => Q.buyCost(1n, 10n, 10n), /AMOUNT_GE_VTOKEN/);
  // the pad's own guarantee: an exact-in buy never spends more than quote_in (EXACT_IN_OVERSPEND)
  for (const q of [5n, 99n, 12_345n, 10n ** 18n + 7n, 31_337n * E18]) {
    for (const elapsed of [0, 1, 299, 600]) {
      const b = Q.quoteBuyExactIn(S, q, CREATED + elapsed, "0x1234");
      assert.ok(b.total <= q, `total ${b.total} > ${q}`);
    }
  }
});

test("clamps: a buy takes at most the tokens left; a sell pays at most the quote raised", () => {
  const huge = Q.quoteBuyExactIn(S, 10n ** 30n, CREATED + 600);
  assert.equal(huge.tokens, S.realTokenReserves);
  const s = Q.quoteSell(S, 10n ** 20n);
  assert.equal(s.gross, S.realQuoteReserves);
  assert.equal(Q.quoteSell(S, 0n).net, 0n); // nothing out (the pad refuses ZERO_OUT)
  const one = Q.quoteSell(S, 1n); // one raw token: floor(vQ / (vT + 1)), fees ceil'd per leg
  assert.equal(one.gross, S.virtualQuoteReserves / (S.virtualTokenReserves + 1n));
  assert.equal(one.net, one.gross - Q.fee(one.gross, 100) - Q.fee(one.gross, 30));
  assert.deepEqual(buyRow(Q.quoteBuyExactIn(S, 4n, CREATED + 600)), ["0", "0", "0", "0", "0", "0"]);
});

test("a completed curve refuses quotes like the pad (BONDING_CURVE_COMPLETE)", () => {
  const done = { ...S, complete: true };
  assert.throws(() => Q.quoteBuyExactIn(done, E18, CREATED), /BONDING_CURVE_COMPLETE/);
  assert.throws(() => Q.quoteSell(done, 1000n), /BONDING_CURVE_COMPLETE/);
});
