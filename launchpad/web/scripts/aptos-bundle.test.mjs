#!/usr/bin/env node
// APTOS 200-WALLET BUNDLE BUYS (lib/move/aptosBundle.ts): capacity, the exact replay of the
// contract's buy math (curve, premium, sell-out, graduation, pool) against REAL bundle_buy receipts
// captured on a localnet (scripts/fixtures/aptos-bundle-localnet.json), the launch plan / chunk
// split, the bundle_buy payload and the receipt reader. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const B = await import("../lib/move/aptosBundle.ts");
const L = await import("../lib/move/aptosLaunchpad.ts");
const P = await import("../lib/bundle/plan.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(path.join(here, "fixtures/aptos-bundle-localnet.json"), "utf8"));
const APT = 100_000_000n;
const cfg = { rpcUrl: "http://127.0.0.1:8080/v1", moduleAddress: "0x" + "ab".repeat(32), module: "launchpad", decimals: 6, nativeDecimals: 8, abi: "v3" };
const addr = (i) => "0x" + (i + 1).toString(16).padStart(64, "0");
const MAINNET_CONFIG = { fee_bps: "100", virtual_native: "550000000000", virtual_token: "1073000000000000", curve_supply: "793100000000000", pool_supply: "206900000000000", graduation_fee: "16000000000" };

function liveOf(c) {
  const [g, vN, vT, realN, realT, poolNative, poolTokens] = c.market_state;
  const p = c.market_params;
  const b = (x) => BigInt(String(x));
  return { graduated: g === true, vN: b(vN), vT: b(vT), realN: b(realN), realT: b(realT), poolNative: b(poolNative), poolTokens: b(poolTokens), creator: L.aptosAddress(p[0]), poolSupply: b(p[5]), graduationFee: b(p[6]), feeBps: b(p[9]) };
}

test("capacity: 200 per transaction at launch and per follow-up, never above the measured-safe 200", () => {
  assert.deepEqual(B.aptosBundleCapacity(200, true), { atLaunch: 200, perChunk: 200 });
  assert.deepEqual(B.aptosBundleCapacity(null, true), { atLaunch: 200, perChunk: 200 });
  assert.deepEqual(B.aptosBundleCapacity(500, true), { atLaunch: 200, perChunk: 200 });
  // An older v3 build (25 legs, no bundle_buy): launch legs only, no follow-ups.
  assert.deepEqual(B.aptosBundleCapacity(25, false), { atLaunch: 25, perChunk: 0 });
  assert.ok(B.APTOS_MAX_BUNDLE_LEGS <= Math.floor(Math.min(B.APTOS_MEASURED_CAP.createV3, B.APTOS_MEASURED_CAP.bundleBuy) * 0.85), "~15% headroom under the measured cap");
  assert.equal(L.APTOS_RULE_LIMITS.maxBundle, B.APTOS_MAX_BUNDLE_LEGS, "the web constant follows the contract's MAX_BUNDLE");
});

test("200 wallets: all in the launch transaction; post-launch: one bulk transaction", () => {
  const cap = B.aptosBundleCapacity(200, true);
  assert.equal(P.describePlan(P.planBundle(200, cap)), "200 in the launch transaction");
  assert.equal(P.describePlan(P.planBundle(200, { atLaunch: 0, perChunk: cap.perChunk })), "1 follow-up transaction (200)");
  // A deployment with a smaller launch cap: the rest go to follow-ups.
  assert.equal(P.describePlan(P.planBundle(200, { atLaunch: 25, perChunk: 200 })), "25 in the launch transaction + 1 follow-up transaction (175)");
  assert.throws(() => P.planBundle(30, B.aptosBundleCapacity(25, false)), /cannot send follow-up/);
});

test("gas limits: measured per leg + 25%, a 200-leg transaction stays under the 2M max_gas_amount", () => {
  assert.ok(B.aptosBundleGasLimit("create", 200) <= 2_000_000 && B.aptosBundleGasLimit("create", 200) >= 1_195_000, "covers the measured worst create (1,194,885 units)");
  assert.ok(B.aptosBundleGasLimit("bulk", 200) <= 2_000_000 && B.aptosBundleGasLimit("bulk", 200) >= 1_080_000, "covers the measured worst bulk (1,080,647 units)");
  assert.equal(B.aptosBundleGasLimit("bulk", 10_000), 2_000_000);
});

test("replay == chain: a premium-paying payer's bundle_buy on the curve, to the token unit", () => {
  const c = fx.cases[0];
  const live = liveOf(c);
  const octas = c.octas.map(BigInt);
  const want = c.bundle_buy_events.map((e) => BigInt(e.token_amount));
  // The premium rate decays every ~1.4 s; find the rate the transaction executed at (<= the read one).
  const read = BigInt(c.buy_terms[0]);
  let matched = null;
  for (let bps = read; bps >= read - 5n && matched === null; bps--) {
    const { legs } = B.aptosReplayBuys(live, bps, octas);
    if (legs.every((l, i) => l.premium === BigInt(c.trade_premiums[i]))) matched = { bps, legs };
  }
  assert.ok(matched, "a premium rate reproduces every leg's premium");
  assert.deepEqual(matched.legs.map((l) => l.tokensOut), want);
  assert.deepEqual(matched.legs.map((l) => l.grossUsed), c.bundle_buy_events.map((e) => BigInt(e.native_amount)));
  // A quote at the read (higher) rate never promises more than the chain delivered.
  const atRead = B.aptosReplayBuys(live, read, octas).legs;
  atRead.forEach((l, i) => assert.ok(l.tokensOut <= want[i]));
});

test("replay == chain: legs crossing graduation (sell-out cap, graduation_split, then pool legs)", () => {
  const c = fx.cases[1];
  const { legs, after } = B.aptosReplayBuys(liveOf(c), 0n, c.octas.map(BigInt));
  assert.deepEqual(legs.map((l) => l.tokensOut), c.bundle_buy_events.map((e) => BigInt(e.token_amount)));
  assert.deepEqual(legs.map((l) => l.grossUsed), c.bundle_buy_events.map((e) => BigInt(e.native_amount)));
  assert.equal(legs.filter((l) => l.graduates).length, 1, "exactly one leg sells out the curve");
  const g = legs.findIndex((l) => l.graduates);
  assert.ok(g > 0 && g < legs.length - 1 && legs[g].grossUsed < legs[g].octas, "the sell-out leg takes only what it needs; later legs trade the pool");
  assert.equal(after.graduated, true);
  assert.equal(c.graduated_after, true);
});

test("on a fresh market the replay equals aptosLaunchPlan (the create_v3 legs) for 200 wallets", () => {
  const octas = P.randomSplit(200, APT / 2n, 3n * APT, 7);
  const plan = L.aptosLaunchPlan(MAINNET_CONFIG, 5n * APT, octas.map((o, i) => ({ recipient: addr(i), octas: o })));
  const { legs } = B.aptosReplayBuys(B.aptosFreshMarket(MAINNET_CONFIG), 0n, [5n * APT, ...octas]);
  assert.equal(legs[0].tokensOut, plan.opening.tokensOut);
  assert.deepEqual(legs.slice(1).map((l) => l.tokensOut), plan.legs.map((l) => l.tokensOut));
  const pct = P.supplyShares(legs.slice(1).map((l) => l.tokensOut), B.APTOS_TOTAL_SUPPLY);
  assert.ok(pct.totalPct > 5 && pct.totalPct < 8, `200 wallets x ~1.75 APT ~ 6% of supply (${pct.totalPct})`);
});

test("a leg that buys nothing is refused before signing, like the chain", () => {
  assert.throws(() => B.aptosReplayBuys(B.aptosFreshMarket(MAINNET_CONFIG), 0n, [APT, 1n]), /Wallet 2.*too small/);
  assert.throws(() => B.aptosReplayBuys(B.aptosFreshMarket(MAINNET_CONFIG), 0n, [0n]), /Wallet 1/);
});

test("max-buy honesty: legs each under the cap but together over it are refused (non-creator only)", () => {
  const cap = 10_000_000_000_000n; // 1% of the supply
  const { legs } = B.aptosReplayBuys(B.aptosFreshMarket(MAINNET_CONFIG), 0n, Array(5).fill(30n * APT));
  const each = legs.map((l) => l.tokensOut);
  assert.ok(each.every((t) => t < cap));
  assert.match(P.maxBuyProblem(each, cap, false), /max-buy window/);
  assert.equal(P.maxBuyProblem(each, cap, true), null, "the creator is exempt");
});

test("bundle_buy payload: contract argument order, full addresses, per-leg minimums; refusals", () => {
  const legs = [{ recipient: "0xabc", octas: 5n, minTokensOut: 7n }, { recipient: addr(1), octas: 9n, minTokensOut: 1n }];
  const call = B.aptosBundleBuyCall(cfg, "0x1234", legs);
  assert.equal(call.function, `${cfg.moduleAddress}::launchpad::bundle_buy`);
  assert.deepEqual(call.functionArguments, [L.aptosAddress("0x1234"), [L.aptosAddress("0xabc"), addr(1)], ["5", "9"], ["7", "1"]]);
  assert.throws(() => B.aptosBundleBuyCall(cfg, "0x1", []), /at least one/);
  assert.throws(() => B.aptosBundleBuyCall(cfg, "0x1", Array.from({ length: 201 }, (_, i) => ({ recipient: addr(i), octas: 1n, minTokensOut: 1n }))), /At most 200/);
  assert.throws(() => B.aptosBundleBuyCall(cfg, "0x1", [{ recipient: "0x0", octas: 1n, minTokensOut: 1n }]), /not an Aptos address/);
  assert.throws(() => B.aptosBundleBuyCall(cfg, "0x1", [{ recipient: addr(0), octas: 0n, minTokensOut: 1n }]), /above zero/);
  assert.throws(() => B.aptosBundleBuyCall(cfg, "0x1", [{ recipient: addr(0), octas: 1n, minTokensOut: 0n }]), /minimum/);
  assert.throws(() => B.aptosBundleBuyCall({ ...cfg, abi: "v2" }, "0x1", legs), /no bulk buy/);
});

test("receipt reader: BundleBuy events in order, one per recipient, recipient checked", () => {
  const ev = (r, t) => ({ type: `${cfg.moduleAddress.replace(/^0x0*/, "0x")}::launchpad::BundleBuy`, data: { recipient: r, token_amount: String(t) } });
  const tx = { hash: "0x1", version: "1", events: [{ type: "0x1::fungible_asset::Deposit", data: {} }, ev(addr(0), 11), ev(addr(1), 22)] };
  assert.deepEqual(B.aptosBundleReceived(cfg, tx, [addr(0), addr(1)]), [11n, 22n]);
  assert.throws(() => B.aptosBundleReceived(cfg, tx, [addr(0)]), /expected 1/);
  assert.throws(() => B.aptosBundleReceived(cfg, tx, [addr(1), addr(0)]), /unexpected wallet/);
});

test("follow-ups run in order, re-quoted, and stop at the first failure", async () => {
  const plan = P.planBundle(200, { atLaunch: 50, perChunk: 60 });
  let state = B.aptosFreshMarket(MAINNET_CONFIG);
  const sent = [];
  const res = await P.runBundleChunks(P.initialProgress(plan, true), async (chunk) => {
    if (chunk.index === 2) throw new Error("Move abort: E_SLIPPAGE");
    const { legs, after } = B.aptosReplayBuys(state, 0n, chunk.wallets.map(() => APT));
    state = after;
    sent.push(chunk.wallets.length);
    return { tx: `0x${chunk.index}`, received: legs.map((l) => l.tokensOut) };
  }, () => {});
  assert.equal(res.ok, false);
  assert.deepEqual(sent, [60]);
  assert.deepEqual(res.progress.map((c) => c.status), ["done", "done", "failed", "not-sent"]);
  const ws = P.walletStatuses(200, res.progress);
  assert.equal(ws.filter((s) => s === "filled").length, 110);
  assert.equal(ws.filter((s) => s === "not-sent").length, 30);
});
