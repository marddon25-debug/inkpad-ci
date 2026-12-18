// lib/fastRouter: route encoding, fee + slippage maths, preset sizing, and the dark-by-default flag.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const R = await import("../lib/fastRouter/route.ts");
const { fastRouterFor } = await import("../lib/fastRouter/config.ts");
const { quoteArcV4 } = await import("../lib/arcV4Quote.ts");
const { arcCandidateSqrtPriceAtTick } = await import("../lib/arcCandidatePreparation.ts");
const { decodeFunctionData } = await import("viem");

const USDC = "0x3600000000000000000000000000000000000000";
const TOKEN = "0x08AdbF431569A1AaCAC2606d2aDCD18F4eBF2A71";
const HOOK = "0x19B58A4555760558763D62f16250bb1890182044";
const ME = "0x10E951fA67B511D044803c7757DA445Ddf646f6d";
const pool = { sqrtPriceX96: arcCandidateSqrtPriceAtTick(400_020), liquidity: 10n ** 24n, lower: -887220, upper: 414_000, tokenIsCurrency0: false, lpFeePips: 0 };

test("dark by default: no flag or no address = no router", () => {
  assert.equal(fastRouterFor("arc-mainnet", { "arc-mainnet": "0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f" }, false), null);
  assert.equal(fastRouterFor("arc-mainnet", {}, true), null);
  assert.equal(fastRouterFor("arc-mainnet", { "arc-mainnet": "0x0000000000000000000000000000000000000000" }, true), null);
  assert.equal(fastRouterFor("arc-mainnet", { "arc-mainnet": "0x5615deb798bb3e4dfa0139dfa1b3d433cc23b72f" }, true), "0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f");
});

test("a launcher buy route: one v4 hop, unlock flag, fee on input; sells take the fee in USDC on the output", () => {
  const key = { fee: 10000, tickSpacing: 200, hooks: HOOK };
  const b = R.launcherRoute({ usdc: USDC, token: TOKEN, side: "buy", amountIn: 25_000_000n, minOut: 1n, to: ME, deadline: 9n, key });
  assert.equal(b.flags, R.F_UNLOCK);
  assert.equal(b.legs[0].hops[0].kind, R.HOP_V4);
  assert.equal(b.tokenOut, TOKEN);
  const s = R.launcherRoute({ usdc: USDC, token: TOKEN, side: "sell", amountIn: 10n ** 20n, minOut: 1n, to: ME, deadline: 9n, key });
  assert.equal(s.flags, R.F_UNLOCK | R.F_FEE_ON_OUT);
  assert.equal(s.tokenOut, USDC);
  // calldata round-trips through the router ABI
  const d = decodeFunctionData({ abi: R.UNI_ROUTER_ABI, data: R.encodeSwap(b) });
  assert.equal(d.functionName, "swap");
  assert.equal(d.args[0].legs[0].hops[0].hooks, HOOK);
  assert.equal(d.args[0].amountIn, 25_000_000n);
});

test("buy quote = pool quote of (input - router fee), net of the hook fee; sell = pool quote less the router fee", () => {
  const amt = 25_000_000n;
  const q = R.quoteLauncherPool(pool, "buy", amt, 100, 30);
  assert.equal(q.routerFee, 75_000n);
  assert.equal(q.out, quoteArcV4(pool, "buy", amt - 75_000n, 0, 100).out);
  assert.ok(q.minOut < q.out && q.minOut === R.applySlippage(q.out, q.slippageBps));
  const bag = q.out;
  const s = R.quoteLauncherPool(pool, "sell", bag, 100, 30);
  const gross = quoteArcV4(pool, "sell", bag, 0, 100).out;
  assert.equal(s.routerFee, (gross * 30n) / 10_000n);
  assert.equal(s.out, gross - s.routerFee);
});

test("auto-slippage: 0.5% floor, twice the impact on top, capped at 10%, unknown impact = the cap", () => {
  assert.equal(R.autoSlippageBps(0), 50);
  assert.equal(R.autoSlippageBps(40), 130);
  assert.equal(R.autoSlippageBps(5_000), 1_000);
  assert.equal(R.autoSlippageBps(NaN), 1_000);
  assert.equal(R.autoSlippageBps(10, 25), 95);
});

test("sell presets: 100% is the exact balance, never a rounded float", () => {
  const bal = 123_456_789_012_345_678_901n;
  assert.equal(R.sellAmount(bal, 100), bal);
  assert.equal(R.sellAmount(bal, 50), bal / 2n);
  assert.equal(R.sellAmount(bal, 25), (bal * 2500n) / 10_000n);
});

test("route flags: Permit2 and measured min-out are opt-in; no v4 hop = no unlock", () => {
  const legs = [{ amountIn: 0n, hops: [R.venueHop("0x4727213D5280B57E3eAE6D1eFF981737A7d695f9", TOKEN, true)] }];
  assert.equal(R.routeFlags(legs, { feeOnOut: false, measureOut: true, permit2: true }), R.F_MEASURE_OUT | R.F_PERMIT2);
});

test("a venue route (pad token): one VENUE hop, measured min-out on a buy, fee on the proceeds of a sell", () => {
  const LR = "0x4727213D5280B57E3eAE6D1eFF981737A7d695f9";
  const DUKE = "0xEd48AB5C1FE3C369e3C06764Fa3a7A524A52353a";
  const b = R.venueRoute({ quote: USDC, token: DUKE, venue: LR, side: "buy", amountIn: 20_000_000n, minOut: 5n, to: ME, deadline: 9n });
  assert.equal(b.flags, R.F_MEASURE_OUT);
  assert.deepEqual([b.legs[0].hops[0].kind, b.legs[0].hops[0].fee, b.legs[0].hops[0].pool], [R.HOP_VENUE, 1, LR]);
  const s = R.venueRoute({ quote: USDC, token: DUKE, venue: LR, side: "sell", amountIn: 10n ** 20n, minOut: 5n, to: ME, deadline: 9n });
  assert.equal(s.flags, R.F_FEE_ON_OUT);
  assert.deepEqual([s.tokenIn, s.tokenOut, s.legs[0].hops[0].fee], [DUKE, USDC, 0]);
});

test("restating a quote from another router's fee to UniRouter's", () => {
  assert.equal(R.restateFee(9970n, 30, 30), 9970n);
  assert.equal(R.restateFee(9970n, 30, 25), 9975n);
  assert.equal(R.restateFee(9970n, 30, 0), 10000n);
});

test("exact-out BUY quote: hook + router fee both come off the USDC input (fee lands in USDC), maxIn = budget", () => {
  const budget = 25_000_000n;
  const q = R.quoteLauncherBuyExactOut(pool, budget, 100, 30);
  assert.equal(q.routerFee, 75_000n); // 0.3% of the budget, in USDC
  assert.equal(q.maxIn, budget); // the full budget is the cap; UniRouter refunds the unspent input
  // amountOut = the forward pool quote of (budget - routerFee) with the HOOK fee taken on the INPUT side, cut by slippage
  const fwd = quoteArcV4(pool, "buy", budget - 75_000n, 100, 0);
  assert.equal(q.amountOut, R.applySlippage(fwd.out, q.slippageBps));
  assert.ok(q.amountOut > 0n && q.slippageBps >= R.AUTO_SLIP_MIN_BPS);
});

test("exact-out BUY route: one v4 hop, unlock flag, NO fee-on-out (fee in USDC on the input), USDC in / token out", () => {
  const key = { fee: 10000, tickSpacing: 200, hooks: HOOK };
  const e = R.launcherRouteExactOut({ usdc: USDC, token: TOKEN, amountOut: 10n ** 18n, maxIn: 25_000_000n, to: ME, deadline: 9n, key });
  assert.equal(e.flags, R.F_UNLOCK); // no F_FEE_ON_OUT -> router fee in USDC off the input
  assert.equal((e.flags & R.F_FEE_ON_OUT), 0);
  assert.equal(e.tokenIn, USDC);
  assert.equal(e.tokenOut, TOKEN);
  assert.equal(e.hops[0].kind, R.HOP_V4);
  assert.equal(e.hops[0].hooks, HOOK);
  const d = decodeFunctionData({ abi: R.UNI_ROUTER_ABI, data: R.encodeSwapExactOut(e) });
  assert.equal(d.functionName, "swapExactOut");
  assert.equal(d.args[0].amountOut, 10n ** 18n);
  assert.equal(d.args[0].maxIn, 25_000_000n);
  assert.equal(d.args[0].hops[0].hooks, HOOK);
});
