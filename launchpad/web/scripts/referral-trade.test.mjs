// TRADE REFERRALS: the referrer earns 20% of the APP FEE their referees pay on Arc launchpad
// trades, attributed off-chain from the PadFeeRouter's AppFeeTaken event. This exercises the PURE
// core (lib/referralTrade.ts): the 20% math, the real-event decode, the dedup key and the bind
// rules. The "@/..." alias it imports through is mapped to real files by scripts/alias-hook.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import fs from "node:fs";

register(new URL("./alias-hook.mjs", import.meta.url));
const {
  APP_FEE_TAKEN_TOPIC0, TRADE_REFERRAL_PERCENT, tradeReferralShare, feeHumanUnits,
  decodeAppFeeTaken, feeEventKey, canBind,
} = await import("../lib/referralTrade.ts");
const { REFERRAL_FEE_SHARE_PCT } = await import("../lib/bridge/fee.ts");

// A REAL AppFeeTaken log, captured live from the Arc PadFeeRouter 0xc832cD4a… (2026-10-22):
//   asset  0x3600…0000 (Arc USDC, 6 dp)   trader 0x4017…4cCc   amount 15000 (= 0.015 USDC fee)
// tx 0x97a82f90…04bc, logIndex 33. Topics: [AppFeeTaken, asset, trader]; data = amount.
const REAL_LOG = {
  data: "0x0000000000000000000000000000000000000000000000000000000000003a98", // 15000
  topics: [
    "0xac72186b37e19861f7a628713e51dc271907a68ac5ccdfff2d284755a7de5ade", // AppFeeTaken
    "0x0000000000000000000000003600000000000000000000000000000000000000", // asset = Arc USDC
    "0x000000000000000000000000401761735b64b70e64424dc833615873b6ff4ccc", // trader
  ],
};

test("the shared share is 20%: trades reuse REFERRAL_FEE_SHARE_PCT", () => {
  assert.equal(TRADE_REFERRAL_PERCENT, 20);
  assert.equal(TRADE_REFERRAL_PERCENT, REFERRAL_FEE_SHARE_PCT, "trade % and the bridge share are the ONE number");
});

test("topic0 is keccak256('AppFeeTaken(address,address,uint256)')", () => {
  assert.equal(APP_FEE_TAKEN_TOPIC0, "0xac72186b37e19861f7a628713e51dc271907a68ac5ccdfff2d284755a7de5ade");
});

test("decodes a REAL Arc fee event: asset, trader, amount", () => {
  const d = decodeAppFeeTaken(REAL_LOG);
  assert.ok(d, "must decode");
  assert.equal(d.asset, "0x3600000000000000000000000000000000000000");
  assert.equal(d.trader, "0x401761735b64b70e64424dc833615873b6ff4ccc");
  assert.equal(d.amount, 15000n);
});

test("a non-AppFeeTaken log decodes to null (fail closed, never a wrong credit)", () => {
  assert.equal(decodeAppFeeTaken({ data: "0x", topics: ["0xdeadbeef"] }), null);
  assert.equal(decodeAppFeeTaken({ data: REAL_LOG.data, topics: [] }), null);
});

test("20% of the fee: 0.015 USDC fee → 0.003 USDC owed", () => {
  const fee = feeHumanUnits(15000n, 6); // Arc USDC is 6-dp
  assert.equal(fee, 0.015);
  assert.equal(tradeReferralShare(fee), 0.003);
  // full chain from the raw event
  const d = decodeAppFeeTaken(REAL_LOG);
  assert.equal(tradeReferralShare(feeHumanUnits(d.amount, 6)), 0.003);
});

test("share math is exactly 20% across magnitudes", () => {
  assert.equal(tradeReferralShare(100), 20);
  assert.equal(tradeReferralShare(0), 0);
  assert.equal(tradeReferralShare(-5), 0);      // non-positive → 0, never negative
  assert.equal(tradeReferralShare(Infinity), 0); // non-finite → 0
});

test("feeHumanUnits refuses garbage scales (untested is not clean, not zero-by-accident)", () => {
  assert.equal(feeHumanUnits(0n, 6), 0);
  assert.equal(feeHumanUnits(-1n, 6), 0);
  assert.equal(feeHumanUnits(15000n, 6), 0.015);
  assert.equal(feeHumanUnits(15000n, 99), 0); // impossible decimals → 0, not a wild number
});

test("dedup key is tx + log index (one tx can take the fee twice)", () => {
  assert.equal(feeEventKey("0xABC", 33), "0xabc:33");
  assert.notEqual(feeEventKey("0xabc", 33), feeEventKey("0xabc", 34));
});

test("bind rules: real addresses, no self-referral, first-touch immutable", () => {
  const A = "0x401761735b64b70e64424dc833615873b6ff4ccc";
  const B = "0xa6274c9b22c127143b201294eddc51c344444444";
  assert.equal(canBind(A, B, undefined), true, "first touch binds");
  assert.equal(canBind(A, B, null), true);
  assert.equal(canBind(A, A, undefined), false, "no self-referral");
  assert.equal(canBind(A, B, B), false, "already bound → never re-bind");
  assert.equal(canBind(A, B, "0xdead..."), false, "any existing binding is immutable");
  assert.equal(canBind("not-an-addr", B, undefined), false);
  assert.equal(canBind(A, "0x123", undefined), false, "malformed referrer");
});

// PLATFORM-FEE REFERRALS: a REAL ArcDynFeeHook FeeTaken log (hook 0x043eFE7c…, token 0xeefCE28b…,
// tx 0xbf321d82…80eb logIndex 11): a sell, fee in USDC, toPlatform 101686 (0.101686 USDC).
const { HOOK_FEE_TAKEN_TOPIC0, decodeHookFeeTaken, platformFeeInUsdc, pairTrader } = await import("../lib/referralTrade.ts");
const REAL_HOOK_LOG = {
  topics: [
    "0x87b9d2304523b83c6e2f8a9199fd6b279818f425a761bd63fe5148f1650a8673",
    "0xcb04bd85aa0d623f537f70b12f38b7e2b61d1caceddac9c6cced27644d03215e",
    "0x000000000000000000000000eefce28b0629f02e5289ed96c1fba4d3fdb46d62",
  ],
  data: "0x00000000000000000000000036000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000018d360000000000000000000000000000000000000000000000000000000000000000",
};

test("hook FeeTaken: real log decodes; topic0 matches the contract", () => {
  assert.equal(HOOK_FEE_TAKEN_TOPIC0, REAL_HOOK_LOG.topics[0]);
  const d = decodeHookFeeTaken(REAL_HOOK_LOG);
  assert.equal(d.token, "0xeefce28b0629f02e5289ed96c1fba4d3fdb46d62");
  assert.equal(d.currency, "0x3600000000000000000000000000000000000000");
  assert.equal(d.toPlatform, 101686n);
  assert.equal(decodeHookFeeTaken({ ...REAL_HOOK_LOG, topics: [REAL_LOG.topics[0]] }), null, "other events ignored");
});

test("platform fee in USDC: USDC as-is, token priced at the swap, unpriceable = 0", () => {
  const usdc = "0x3600000000000000000000000000000000000000", tok = "0xeefce28b0629f02e5289ed96c1fba4d3fdb46d62";
  assert.equal(platformFeeInUsdc({ currency: usdc, token: tok, toPlatform: 101686n }, null), 101686n);
  // a buy: 1,000 USDC (6dp) in for 2,000,000 tokens (18dp) gross; 1% = 20,000 tokens -> 10 USDC
  const swap = { usdcAbs: 1_000_000_000n, tokenAbs: 2_000_000n * 10n ** 18n };
  assert.equal(platformFeeInUsdc({ currency: tok, token: tok, toPlatform: 20_000n * 10n ** 18n }, swap), 10_000_000n);
  assert.equal(platformFeeInUsdc({ currency: tok, token: tok, toPlatform: 1n }, null), 0n, "never guessed");
  assert.equal(platformFeeInUsdc({ currency: usdc, token: tok, toPlatform: 0n }, null), 0n);
});

test("pairTrader: nearest router fee in the tx; none = null", () => {
  const fees = [{ logIndex: 3, trader: "0xa" }, { logIndex: 20, trader: "0xb" }];
  assert.equal(pairTrader(5, fees), "0xa");
  assert.equal(pairTrader(18, fees), "0xb");
  assert.equal(pairTrader(5, []), null);
});
