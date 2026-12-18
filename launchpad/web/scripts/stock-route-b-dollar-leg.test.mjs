// STARKPad stock route B, the dollar leg picker (lib/server/starknet/dollarLeg.ts): cheapest safe route between
// Rhino.fi and Layerswap, with probes, pinned recipient, fresh quotes, caps, ETA and cost bounds. Pure, no network.
import test from "node:test";
import assert from "node:assert/strict";
const L = await import("../lib/server/starknet/dollarLeg.ts");

const BOX = "0x00000000000000000000000000000000000B0C5a";
const NOW = 1_800_000_000_000;
const A = 500_000_000n; // $500
const q = (o = {}) => ({ provider: "layerswap", path: "USDC>USDG", side: "buy", amountIn6: A, receive6: 499_400_000n, minReceive6: 497_000_000n, min6: 1_000_000n, max6: 1_000_000_000n, etaS: 20, quotedAt: NOW - 1_000, recipient: BOX, ...o });
const policy = (o = {}) => ({ ...L.legPolicyFromEnv(BOX, { STOCK_LEG_PROBED: "layerswap:buy:USDC>USDG,rhino:buy:USDC>USDG,layerswap:buy:ETH>USDG" }), ...o });

test("safe default: with no probes recorded, no route is usable", () => {
  const r = L.pickDollarLeg([q()], A, 0n, L.legPolicyFromEnv(BOX, {}), NOW);
  assert.equal(r.pick, null);
  assert.deepEqual(r.rejected.map((x) => x.why), ["not probed"]);
});

test("cheapest guaranteed delivery wins; a tie goes to the faster route", () => {
  const ls = q(), rh = q({ provider: "rhino", minReceive6: 498_500_000n, receive6: 499_000_000n, etaS: 30 });
  assert.equal(L.pickDollarLeg([ls, rh], A, 0n, policy(), NOW).pick.provider, "rhino");
  const tie = q({ provider: "rhino", etaS: 9 });
  assert.equal(L.pickDollarLeg([ls, tie], A, 0n, policy(), NOW).pick.etaS, 9);
  // our own extra cost (e.g. a Kyber leg) counts against a path
  const eth = q({ path: "ETH>USDG", minReceive6: 498_000_000n, ourCost6: 2_000_000n });
  assert.equal(L.pickDollarLeg([ls, eth], A, 0n, policy(), NOW).pick.path, "USDC>USDG");
});

test("automatic fallback: a provider over its max, slow, stale or pricey drops out and the other carries the order", () => {
  const ls = q();
  for (const [bad, why] of [
    [{ max6: 100_000_000n }, "above the provider's max"],
    [{ etaS: 90 }, "too slow"],
    [{ quotedAt: NOW - 20_000 }, "quote too old"],
    [{ quotedAt: NOW + 5_000 }, "quote too old"],
    [{ minReceive6: 490_000_000n }, "too expensive"],
    [{ recipient: "0x000000000000000000000000000000000000dEaD" }, "recipient is not ours"],
    [{ amountIn6: A - 1n }, "quoted for a different amount"],
    [{ minReceive6: 499_500_000n }, "quote doesn't add up"],
    [{ receive6: A * 2n, minReceive6: A }, "quote doesn't add up"],
  ]) {
    const rh = q({ provider: "rhino", minReceive6: 499_000_000n, ...bad });
    const r = L.pickDollarLeg([rh, ls], A, 0n, policy(), NOW);
    assert.equal(r.pick?.provider, "layerswap", why);
    assert.deepEqual(r.rejected, [{ provider: "rhino", path: "USDC>USDG", why }]);
  }
});

test("order caps refuse before any quote: per order and per day; nothing safe -> a plain refusal", () => {
  assert.match(L.pickDollarLeg([q()], 1_000_000_001n, 0n, policy(), NOW).why, /per-order cap of \$1,000/);
  assert.match(L.pickDollarLeg([q()], A, 9_600_000_000n, policy(), NOW).why, /cap of \$10,000 is used up/);
  assert.match(L.pickDollarLeg([q({ etaS: 999 })], A, 0n, policy(), NOW).why, /No route can carry this order safely/);
  assert.equal(L.pickDollarLeg([], 0n, 0n, policy(), NOW).pick, null);
});

test("env can tighten but never loosen; junk probe entries are ignored", () => {
  const p = L.legPolicyFromEnv(BOX, { STOCK_LEG_MAX_ETA_S: "999", STOCK_LEG_MAX_COST_BPS: "5000", STOCK_LEG_QUOTE_TTL_MS: "x", STOCK_LEG_ORDER_CAP_USD: "250", STOCK_LEG_DAY_CAP_USD: "1e9", STOCK_LEG_PROBED: "rhino:buy:USDC>USDG, evil, layerswap:sell:USDG>USDC;rm" });
  assert.equal(p.maxEtaS, 120); assert.equal(p.maxCostBps, 150); assert.equal(p.quoteTtlMs, 15_000);
  assert.equal(p.perOrderCap6, 250_000_000n); assert.equal(p.perDayCap6, 10_000_000_000n);
  assert.deepEqual([...p.probed], ["rhino:buy:USDC>USDG"]);
  assert.equal(L.costBps(q()), 60);
});

test("live order bound: expected cost over 1% or ETA over 60 s refuses; env only tightens", () => {
  const ok = { amountIn6: 100_000_000n, receive6: 99_900_000n, etaS: 14 };
  assert.equal(L.legOutOfBounds(ok, {}), null);
  assert.match(L.legOutOfBounds({ ...ok, etaS: 61 }, {}), /slow/);
  assert.match(L.legOutOfBounds({ ...ok, receive6: 98_900_000n }, {}), /expensive/);
  assert.equal(L.legOutOfBounds({ ...ok, receive6: 99_000_000n }, {}), null, "exactly 1% is allowed");
  assert.match(L.legOutOfBounds({ ...ok, receive6: 0n }, {}), /empty/);
  assert.match(L.legOutOfBounds({ ...ok, receive6: 99_700_000n }, { STOCK_LEG_MAX_COST_BPS: "5" }), /expensive/);
  // 2026-12-14 live: Layerswap's sale leg is a flat ~$0.12 (+~0.1%): a $5 sale (2.4%) and a $10 sale pass; the flat
  // allowance is $0.25, so a small order losing more than that is still refused
  assert.equal(L.LEG_FLAT_FEE_OK6, 250_000n);
  assert.equal(L.legOutOfBounds({ amountIn6: 5_000_000n, receive6: 4_882_072n, etaS: 14 }, {}), null);
  assert.equal(L.legOutOfBounds({ amountIn6: 10_000_000n, receive6: 9_877_488n, etaS: 14 }, {}), null);
  assert.match(L.legOutOfBounds({ amountIn6: 10_000_000n, receive6: 9_740_000n, etaS: 14 }, {}), /expensive/);
  assert.equal(L.legOutOfBounds({ ...ok, etaS: 100 }, { STOCK_LEG_MAX_ETA_S: "999" }), null, "capped at 120 s");
  assert.match(L.legOutOfBounds({ ...ok, etaS: 121 }, { STOCK_LEG_MAX_ETA_S: "999" }), /slow/);
});
