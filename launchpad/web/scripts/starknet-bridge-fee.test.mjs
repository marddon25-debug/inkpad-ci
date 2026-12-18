// STARKPad's 1% bridge fee: one config rate with a hard cap, rounded down, OFF for a bad recipient, charged once (in
// the transaction the user signs), and its own line in the quote. Pure helpers imported; server files pinned by source.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const F = await import("../lib/starknet/bridgeFee.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SN_OK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";

test("rate: 100 bps by default, capped in code, 0 for junk", () => {
  assert.equal(F.BRIDGE_FEE_BPS, 100);
  assert.equal(F.bridgeFeeBps(100, true), 100);
  assert.equal(F.bridgeFeeBps(5000, true), F.BRIDGE_FEE_CAP_BPS, "a typo can't charge 50%");
  assert.equal(F.bridgeFeeBps(37.9, true), 37);
  assert.equal(F.bridgeFeeBps("abc", true), 0);
  assert.equal(F.bridgeFeeBps(-5, true), 0);
});

test("maths: 1% of the amount bridged, rounded DOWN, never above the cap", () => {
  assert.equal(F.bridgeFeeOf(25_000_000n, 100), 250_000n, "25 USDC -> 0.25");
  assert.equal(F.bridgeFeeOf(99n, 100), 0n, "dust rounds to nothing");
  assert.equal(F.bridgeFeeOf(12_345_678n, 100), 123_456n, "floor, not round");
  assert.equal(F.bridgeFeeOf(10n ** 24n, 100_000), 10n ** 22n, "a huge bps is capped at 1%");
  assert.equal(F.bridgeFeeOf(0n, 100), 0n);
  for (const raw of [1n, 7n, 101n, 999_999n, 123_456_789_012_345_678n]) assert.ok(F.bridgeFeeOf(raw, 100) * 100n <= raw, `never more than 1% of ${raw}`);
});

test("fail closed: an unset or malformed recipient means NO fee", () => {
  assert.equal(F.starknetRecipientOk(SN_OK), true);
  for (const bad of ["", "0x", "0x0", "0xzz", "1234", null, undefined, "0x" + "f".repeat(64)]) assert.equal(F.starknetRecipientOk(bad), false, String(bad));
  assert.equal(F.bridgeFeeBps(100, F.starknetRecipientOk("")), 0);
  assert.equal(F.evmRecipientOk("0x" + "0".repeat(40)), false);
  assert.equal(F.evmRecipientOk("0x" + "a".repeat(40)), true);
  assert.equal(F.evmRecipientOk("0xabc"), false);
});

test("quote line: its own 'Platform fee (1%)' line (shown as 'STARKPad fee (1%)') with the amount", () => {
  const l = F.bridgeFeeLine(100, "0.25", "USDC", 0.25);
  assert.equal(l.label, "Platform fee (1%)");
  assert.equal(l.kind, "fee");
  assert.equal(l.usd, 0.25);
  assert.match(l.note, /^0\.25 USDC, in the transaction you sign$/);
  // The breakdown renames it to the brand: "STARKPad fee (1%)".
  assert.match(src("components/starknet/brand.tsx"), /replace\(\/\\bPlatform fee\\b\/g, `\$\{brand\} fee`\)/);
});

test("out of Starknet: the fee helper is the one path, sent in the signed Starknet transaction, never to a bad address", () => {
  const o = src("lib/server/starknet/bridgeOut.ts");
  assert.match(o, /function outFee\(raw: bigint\)/);
  assert.match(o, /starknetRecipientOk\(c\.starknet\)/);
  assert.match(o, /console\.error\("\[starknet\] bridge fee: STARKPAD_FEE_RECIPIENT is not a valid Starknet address - no fee charged"\)/);
  assert.doesNotMatch(o, /feeOf\(/, "no second fee formula");
  assert.match(o, /if \(feeRaw > 0n && fee\.to\) calls\.push/);
  assert.match(o, /if \(feeRaw > 0n && feeTo\) calls\.push/);
  assert.match(o, /bd\.push\(bridgeFeeLine\(fee\.bps/);
  assert.match(o, /createBridge\([^)]*\}, \{ noFee: true \}\)/, "Layerswap's own path adds no second fee");
  // The fee comes off what is bridged, so `receive` (and the destination amount) is already after it.
  assert.match(o, /const net = p\.raw - feeRaw;/);
});

test("no double charge on a chained route: the bridge leg pays the 1%, the destination swap none", () => {
  const o = src("lib/server/starknet/bridgeOut.ts");
  const chained = o.slice(o.indexOf("async function chainedRoutes"), o.indexOf("export function rankRoutes"));
  assert.ok(chained.length > 200);
  assert.doesNotMatch(chained, /outFee|bridgeFeeOf|bridgeFeeLine/, "no fee added for the swap leg");
  assert.match(chained, /planOut\(\{ \.\.\.r, destToken: "USDC" \}/, "leg 1 is the normal planner (its one fee)");
  // The destination routers are called without any integrator fee.
  assert.doesNotMatch(src("lib/server/starknet/srcswap.ts"), /appFees|feeReceiver|platformFeeBps|integratorFee|referrer=/);
});

test("into Starknet and Pay-with buys: one fee, never two", () => {
  const r = src("lib/server/starknet/router.ts");
  assert.match(r, /const srcFeeRaw = feeInSwap \? 0n : sourceFeeRaw;/, "a route ending in a Starknet swap takes no source fee");
  assert.match(r, /if \(fee\.bps > 0 && !feeAtSource && !feeInSwap\)/, "the Starknet arrival fee only when nothing else took it");
  assert.match(src("app/api/starknet/swap/route.ts"), /purpose === "bridge-in"/, "the arrival swap carries the bridge's fee, not the 0.3% app fee on top");
  const fees = src("lib/server/starknet/fees.ts");
  // the rate is the fee schedule's (1% today, 0.3% with NEXT_PUBLIC_STARKPAD_FEES_V2: scripts/starknet-fees-v2.test.mjs)
  assert.match(fees, /export const STARKPAD_FEE_BPS = STARKPAD_FEES\.bridgeBps;/);
  assert.match(fees, /return Math\.min\(STARKPAD_FEE_BPS, Number\(s\)\);/, "config capped at 1%");
});

test("ranking + fallback wiring: out plans rank on net received, quotes run in parallel with deadlines, a failed build re-quotes", () => {
  const o = src("lib/server/starknet/bridgeOut.ts");
  assert.match(o, /return rankInto\(rs\.map/);
  assert.match(o, /withDeadline\(chainedRoutes\(r, p, coin!\), CHAINED_MS/);
  assert.match(o, /withDeadline\(cctpRoutes\(/);
  assert.match(o, /PROVIDER_MS, "Layerswap is slow to answer"\)/);
  const e = src("components/starknet/bridgeOutEngine.ts");
  assert.match(e, /const next = withoutRoute\(fresh\?\.routes \?\? routes \?\? \[\], route\.id\);/);
  assert.match(e, /Switched to the next best route - check the amount and send again\./);
});
