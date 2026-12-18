// FUNDING THE BUNDLE WALLETS (lib/bundleFund.ts): 0.5% from the same chain, 1% from another chain, one signature, the
// hub pays the rest. Owner rule 2026-10-29.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./alias-hook.mjs", import.meta.url));
const F = await import("../lib/bundleFund.ts");
const U = (n) => BigInt(Math.round(n * 1e6));
const GAS = 50_000n; // GAS_BUFFER_USDC, 0.05

test("rates: 0.5% same chain, 1% cross chain", () => {
  assert.equal(F.BUNDLE_FUND_FEE_BPS, 50);
  assert.equal(F.BUNDLE_XFUND_FEE_BPS, 100);
  assert.equal(F.feeAt(U(100), 50), U(0.5));
  assert.equal(F.feeAt(U(100), 100), U(1));
  assert.equal(F.feeAt(0n, 100), 0n);
});

test("same chain: 5 wallets × 10 USDC = one 50.25 + 0.2515 fee + hub gas transfer; the hub pays 4 wallets + the fee", () => {
  const p = F.planSameChain([U(10), U(10), U(10), U(10), U(10)], GAS);
  assert.deepEqual(p.credit, Array(5).fill(U(10.05)));
  assert.equal(p.fee, U(0.25125)); // 0.5% of 50.25 credited
  assert.equal(p.hubGas, 5n * F.HUB_GAS_PER_TRANSFER); // 4 payouts + the fee transfer
  assert.equal(p.total, U(50.25) + p.fee + p.hubGas);
  // the hub can always cover what it pays out: everyone else's credit + the fee, with its own credit left over
  assert.ok(p.total - p.credit[0] - p.hubGas === p.credit.slice(1).reduce((a, b) => a + b, 0n) + p.fee);
});

test("same chain: a wallet with 0 gets nothing and costs no payout gas", () => {
  const p = F.planSameChain([U(1), 0n, U(1)], GAS);
  assert.deepEqual(p.credit, [U(1.05), 0n, U(1.05)]);
  assert.equal(p.hubGas, 2n * F.HUB_GAS_PER_TRANSFER);
});

test("cross chain: the bridge must deliver every credit + the hub's payout gas; the 1% is inside the route, not added here", () => {
  const n = F.crossChainNeed([U(10), U(10), U(10)], GAS);
  assert.deepEqual(n.credit, Array(3).fill(U(10.05)));
  assert.equal(n.hubGas, 2n * F.HUB_GAS_PER_TRANSFER);
  assert.equal(n.deliver, U(30.15) + n.hubGas);
});

test("cross chain: what arrives is split pro rata (a short fill is shared, a surplus stays in the hub), never more than arrived", () => {
  const credit = [U(10), U(20), U(30)], gas = U(0.005);
  const exact = F.splitArrival(U(60) + gas, credit, gas);
  assert.deepEqual(exact, credit);
  const surplus = F.splitArrival(U(61), credit, gas);
  assert.deepEqual(surplus, credit);
  const short = F.splitArrival(U(30) + gas, credit, gas);
  assert.deepEqual(short, [U(5), U(10), U(15)]);
  assert.ok(short.reduce((a, b) => a + b, 0n) <= U(30));
  assert.deepEqual(F.splitArrival(0n, credit, gas), [0n, 0n, 0n]);
});

test("cross chain sizing: input scaled from the probe rate, with margin, always delivers at least the need at that rate", () => {
  // probe: 1 USDC (6 dp) in -> 0.985 USDC (18 dp) out at Arc
  const probeIn = 1_000_000n, probeOut = 985_000_000_000_000_000n;
  const need18 = 30_000_000n * 10n ** 12n; // 30 USDC
  const inAmt = F.inputFor(need18, probeIn, probeOut);
  assert.ok((inAmt * probeOut) / probeIn >= need18, "at the probe rate it covers the need");
  assert.ok(inAmt <= (30_000_000n * 10_000n * 1_007n) / (9_850n * 1_000n), "but not much more (need / rate + 0.6% margin)");
  assert.equal(F.inputFor(need18, 0n, probeOut), 0n);
});

test("the fee line itemises platform fee, bridge provider and gas", () => {
  assert.equal(F.fundFeeLine({ crossChain: false, platformUsd: 0.25, providerUsd: null, gasUsd: 0.0125 }), "Platform fee 0.5% ($0.25) · gas $0.01");
  assert.equal(F.fundFeeLine({ crossChain: true, platformUsd: 0.3, providerUsd: 0.04, gasUsd: 0.006 }), "Platform fee 1% ($0.30) · bridge provider $0.04 · gas $0.0060");
  assert.match(F.fundFeeLine({ crossChain: true, platformUsd: 1, providerUsd: null, gasUsd: 0 }), /bridge provider -/);
});

test("wiring: Relay quotes bundle funding at 1%, the dashboard funds through the hub (not the 3% funder), every leg named", () => {
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const relay = src("lib/server/relay.ts");
  assert.match(relay, /const bundleFund = b\.purpose === "bundle-fund";/);
  assert.match(relay, /fee: String\(BUNDLE_XFUND_FEE_BPS\)/);
  assert.match(relay, /platformFeeBps = appFees \? \(bundleFund \? BUNDLE_XFUND_FEE_BPS : bridgeFeeBps\(\)\) : 0/);
  assert.match(src("lib/client/relay.ts"), /purpose\?: "bundle-fund"/);
  const fund = src("lib/client/bundleFund.ts");
  assert.match(fund, /purpose: "bundle-fund"/);
  assert.match(fund, /refunded by the bridge/);
  assert.match(fund, /fill\.status !== "success"/);
  const dash = src("components/bundle/BundleDashboard.tsx");
  assert.match(dash, /fundSameChain\(\{ owner: address, wallets: fw/);
  assert.ok(!/fundOneTx\(\{ funder/.test(dash), "same-chain Fund no longer goes through the 2%/10 funder");
  assert.match(dash, /retryPayouts\(lastFund\.hub/);
  assert.match(dash, /Another chain · 1%/);
  assert.match(dash, /From Arc · 0\.5%/);
  const eng = src("lib/client/arcWalletBundle.ts");
  assert.match(eng, /export async function hubFanOut/);
  assert.match(eng, /nothing was sent/);
});
