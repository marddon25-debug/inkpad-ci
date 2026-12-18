// The bridge referral credits 20% of the bridge fee (0.2% of the burned amount at the live 1%
// fee) - derived from the fee, never a number from the request body. Exercised against the real
// DepositForBurn decoder.
import assert from "node:assert/strict";
import { test } from "node:test";
import { burnFromReceiptLogs, CCTP_V2, ARC_DOMAIN } from "../lib/cctp.ts";
import { bridgeReferralBps, bridgeFeeBps, tradeReferralBps, REFERRAL_FEE_SHARE_PCT } from "../lib/bridge/fee.ts";
import fs from "node:fs";

// bridgeReferralBps()/bridgeFeeBps() live in the pure fee module, where BOTH the browser's quote
// and the server's credit read them from - so this test covers the real derived rate, not a copy.
//
// lib/server/referrals.ts cannot be imported here (it pulls in ./kv with an extensionless
// specifier Node's ESM loader will not resolve), so its source is checked for taking BOTH rates
// from the shared module: the trade credit is tradeReferralBps(<live app fee>), never a constant.
const src = fs.readFileSync(new URL("../lib/server/referrals.ts", import.meta.url), "utf8");
const serverImportsSharedRate = /import \{ bridgeReferralBps, tradeReferralBps \} from "@\/lib\/bridge\/fee"/.test(src);
const serverTradeRateIsLive = /referralTradeBps = \(\): number => tradeReferralBps\(APP_SWAP_FEE_BPS\)/.test(src) && !/export const REFERRAL_BPS = /.test(src);

// captured from the real Base-fork burn of 100 USDC to Arc (2026-09-16)
const LOGS = [{
  address: CCTP_V2.tokenMessenger.toLowerCase(),
  topics: ["0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5",
    "0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    "0x00000000000000000000000051c72848c68a965f66fa7a88855f9f7784502a7f",
    "0x00000000000000000000000000000000000000000000000000000000000003e8"],
  data: "0x0000000000000000000000000000000000000000000000000000000005f5e100000000000000000000000000a6274c9b22c127143b201294eddc51c344444444000000000000000000000000000000000000000000000000000000000000001a00000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000cb300000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000000",
}];

test("rates: bridge AND trade referrals are always 20% of the LIVE fee", () => {
  assert.equal(REFERRAL_FEE_SHARE_PCT, 20);
  assert.ok(serverTradeRateIsLive, "the trade credit is 20% of the live app fee, not a fixed share of volume");
  // pinned at both app-fee levels the owner uses: 20% of the fee, as bps of volume
  assert.equal(tradeReferralBps(30), 6, "0.3% fee: 6 bps of volume = 20% of the fee");
  assert.equal(tradeReferralBps(100), 20, "1% fee: 20 bps of volume = 20% of the fee");
  for (const fee of [30, 100, 45, 1]) assert.equal(tradeReferralBps(fee) / fee, 0.2, `exactly 20% at ${fee} bps`);
  assert.equal(tradeReferralBps(0), 0);
  // a $1,000 trade at a 0.3% fee pays $3 in fees and $0.60 to the referrer
  assert.equal((1000 * tradeReferralBps(30)) / 10_000, 0.6);
  assert.ok(serverImportsSharedRate, "the server must credit with the SAME derived rate the UI quotes");
  assert.equal(bridgeReferralBps(200), 40, "at a 2% fee the referral is 40 bps = 20% of the fee");
  assert.equal(bridgeReferralBps(100), 20, "at a 1% fee it is 20 bps = still exactly 20% of the fee");
  assert.equal(Math.round((bridgeReferralBps() / bridgeFeeBps()) * 100), 20, "always 20% of whatever the live fee is");
});

test("the credited volume comes from the burn event, not from any caller", () => {
  const burn = burnFromReceiptLogs(LOGS);
  assert.ok(burn, "DepositForBurn must decode");
  assert.equal(burn.destinationDomain, ARC_DOMAIN);
  assert.equal(burn.depositor, "0x51c72848c68a965f66fa7a88855f9f7784502a7f");
  const burned = Number(burn.amount) / 1e6;        // exactly what the route credits
  assert.equal(burned, 100);
  assert.equal((burned * bridgeReferralBps()) / 10000, 0.22, "100 USDC bridged → 0.22 USDC to the referrer at the 1.1% fee (20% of 1.10)");
});

test("a receipt with no Circle burn credits nothing, whatever the body claims", () => {
  assert.equal(burnFromReceiptLogs([]), null);
  // right event, wrong contract: an impostor log must not be read as a burn
  assert.equal(burnFromReceiptLogs([{ ...LOGS[0], address: "0x0000000000000000000000000000000000000001" }]), null);
});
