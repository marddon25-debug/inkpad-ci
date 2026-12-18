// Paying for any Starknet token from another chain (lib/starknet/payCross.ts): which routes are
// offered, that STARKPad's platform fee is charged exactly once, and the arrival swap plan.
// Offline - pure data, shaped like real /api/starknet/route plans quoted 2026-12-07.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const { feeCharges, chargesOnce, platformFeeOf, selectPayRoutes, routeFeeBps, arrivalPlan, payStage, STAGE_TEXT } = await import("../lib/starknet/payCross.ts");
const { rankInto } = await import("../lib/starknet/bridgeRank.ts");

const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const TOKEN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const ls = { kind: "layerswap", network: "BASE_MAINNET", sourceToken: "USDC", destinationToken: "USDC", amount: 100, receive: 99.936128, seconds: 7 };
const avnu = { kind: "avnu", sell: SN_USDC, buy: TOKEN, sellSymbol: "USDC", buySymbol: "STARKPAD", amount: "99936128", out: "1703153531620599204413440" };
const srcFee = { kind: "fee", chainId: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", to: "0x1", amount: "1000000", decimals: 6, bps: 100 };
const snFee = { kind: "snfee", token: TOKEN, symbol: "STARKPAD", to: "0x2", bps: 100, amount: "1" };
const route = (id, legs, extra = {}) => ({ id, legs, receive: "1000", receiveDecimals: 0, outputUsd: 90, inputUsd: 100, seconds: 10, tags: [], starknetSigner: legs.some((l) => l.kind === "avnu" || l.kind === "snfee"), breakdown: [], ...extra });

test("fee: a swap-ending route charges once, in the arrival swap", () => {
  assert.deepEqual(feeCharges({ legs: [ls, avnu] }, 100), ["arrival"]);
  assert.equal(chargesOnce({ legs: [ls, avnu] }, 100), true);
});

test("fee: a direct route charges once, on the source chain or on Starknet", () => {
  assert.deepEqual(feeCharges({ legs: [ls, srcFee] }, 100), ["source"]);
  assert.deepEqual(feeCharges({ legs: [ls, snFee] }, 100), ["starknet"]);
});

test("fee: a source fee AND an arrival swap is a double charge (refused)", () => {
  assert.equal(chargesOnce({ legs: [ls, srcFee, avnu] }, 100), false);
  assert.equal(chargesOnce({ legs: [ls, avnu, snFee] }, 100), false);
  assert.equal(chargesOnce({ legs: [srcFee, ls, snFee] }, 100), false);
});

test("fee: off (0 bps) means no charge anywhere, the arrival swap included", () => {
  assert.deepEqual(feeCharges({ legs: [ls, avnu] }, 0), []);
  assert.equal(chargesOnce({ legs: [ls, avnu] }, 0), true);
  assert.equal(chargesOnce({ legs: [ls, srcFee] }, 0), false); // a fee leg while the fee is off
});

test("fee: a route with the fee on but no charge at all is refused too (never free by accident... or hidden)", () => {
  assert.equal(chargesOnce({ legs: [ls] }, 100), false);
});

test("fee math: rounded down, never above bps, zero on dust", () => {
  assert.equal(platformFeeOf(100_000_000n, 100), 1_000_000n);
  assert.equal(platformFeeOf(99n, 100), 0n);
  assert.equal(platformFeeOf(12_345n, 30), 37n); // 37.035 -> 37
  assert.equal(platformFeeOf(0n, 100), 0n);
  assert.equal(platformFeeOf(10n ** 30n, 0), 0n);
  // one charge on the whole amount, not one per leg: 1% of 100 USDC, not 1% then 1% again
  const once = platformFeeOf(100_000_000n, 100);
  const twice = once + platformFeeOf(100_000_000n - once, 100);
  assert.ok(once < twice);
  assert.equal(once, 1_000_000n);
});

test("fee rate: from the plan, else the route's fee leg, else its breakdown label", () => {
  assert.equal(routeFeeBps({ legs: [ls, avnu] }, 100), 100);
  assert.equal(routeFeeBps({ legs: [ls, srcFee] }), 100);
  assert.equal(routeFeeBps({ legs: [ls, avnu], breakdown: [{ label: "Platform fee (1%)" }] }), 100);
  assert.equal(routeFeeBps({ legs: [ls, avnu], breakdown: [{ label: "Platform fee (0.3%)" }] }), 30);
  assert.equal(routeFeeBps({ legs: [ls] }), 0);
});

test("route selection: double-charging routes never reach the user", () => {
  const good = route("ls+avnu", [ls, avnu]);
  const bad = route("ls+fee+avnu", [ls, srcFee, avnu], { receive: "2000", outputUsd: 99 });
  assert.deepEqual(selectPayRoutes([bad, good], { hasStarknetSigner: true, feeBps: 100 }).map((r) => r.id), ["ls+avnu"]);
});

test("route selection: no plan rate -> each route's own label decides", () => {
  const good = route("ls+avnu", [ls, avnu], { breakdown: [{ label: "Platform fee (1%)" }] });
  const direct = route("ls+fee", [ls, srcFee]);
  assert.deepEqual(selectPayRoutes([good, direct], { hasStarknetSigner: true }).map((r) => r.id), ["ls+avnu", "ls+fee"]);
});

test("route selection: without a Starknet signer, a route that finishes without one leads only within 2%", () => {
  const swap = route("swap", [ls, avnu], { outputUsd: 100 });
  const near = route("near", [ls, srcFee], { outputUsd: 98.5 });
  const far = route("far", [ls, srcFee], { outputUsd: 90 });
  assert.deepEqual(selectPayRoutes([swap, near], { hasStarknetSigner: false, feeBps: 100 }).map((r) => r.id), ["near", "swap"]);
  assert.deepEqual(selectPayRoutes([swap, far], { hasStarknetSigner: false, feeBps: 100 }).map((r) => r.id), ["swap", "far"]);
  assert.deepEqual(selectPayRoutes([near, swap], { hasStarknetSigner: true, feeBps: 100 }).map((r) => r.id), ["near", "swap"]);
});

test("route selection: the ranked default (fastest within 2% of the best net) still applies after filtering", () => {
  const fast = route("layerswap", [ls, avnu], { receive: "1686121", receiveDecimals: 0, outputUsd: 87.68, inputUsd: 99.97, seconds: 10 });
  const slow = route("kyber", [{ kind: "src" }, ls, avnu], { receive: "1676525", receiveDecimals: 0, outputUsd: 87.18, inputUsd: 99.97, seconds: 15 });
  const out = rankInto(selectPayRoutes([slow, fast], { hasStarknetSigner: true, feeBps: 100 }));
  assert.equal(out[0].id, "layerswap");
  assert.ok(out[0].tags.includes("Recommended"));
});

test("arrival swap: sells exactly what this bridge delivered, output scaled", () => {
  const p = arrivalPlan(avnu, { before: 5_000_000n, now: 5_000_000n + 99_936_128n });
  assert.equal(p.amount, 99_936_128n);
  assert.equal(p.expectedOut, BigInt(avnu.out));
  assert.equal(p.partial, false);
  assert.equal(p.sell, SN_USDC);
  assert.equal(p.buy, TOKEN);
});

test("arrival swap: a short delivery sells only that, never the wallet's own tokens", () => {
  const p = arrivalPlan(avnu, { before: 5_000_000n, now: 5_000_000n + 49_968_064n });
  assert.equal(p.amount, 49_968_064n);
  assert.equal(p.expectedOut, BigInt(avnu.out) / 2n);
  assert.equal(p.partial, true);
});

test("arrival swap: an over-delivery is capped at the plan; nothing arrived = no swap", () => {
  assert.equal(arrivalPlan(avnu, { before: 0n, now: 10n ** 12n }).amount, 99_936_128n);
  assert.equal(arrivalPlan(avnu, { before: 7n, now: 7n }), null);
  assert.equal(arrivalPlan(avnu, { before: 7n, now: 3n }), null); // balance dropped (spent elsewhere)
  assert.equal(arrivalPlan(ls, { before: 0n, now: 1n }), null); // not a swap leg
});

test("status: a run is a status until its last receipt, never a trade", () => {
  const legs = [ls, avnu];
  assert.equal(payStage([{ state: "now" }, { state: "next" }], legs, false), "bridging");
  assert.equal(payStage([{ state: "done" }, { state: "now" }], legs, false), "swapping");
  assert.equal(payStage([{ state: "done" }, { state: "fail" }], legs, false), "failed");
  assert.equal(payStage([{ state: "done" }, { state: "done" }], legs, true), "done");
  assert.equal(payStage([{ state: "done" }, { state: "next" }], legs, false), "sent");
  assert.match(STAGE_TEXT.sent, /not a trade/);
  assert.equal(payStage([{ state: "now" }, { state: "next" }, { state: "next" }], [srcFee, ls, avnu], false), "signing");
});

// The live 2026-12-07 quote: $99.97 Base USDC -> 1,663,771.71 STARKPAD, valued at a dust price of
// $0.000052 (52 raw USDC for one token) = $86.52; AVNU's own price $0.00005887; pool bid/ask
// $0.0000576 / $0.0000589. The control (USDC -> USDC) matched its itemised fees to $0.03.
const { dustPriced, revalueRoute } = await import("../lib/starknet/payCross.ts");
test("value: a one-token quote under 1,000 raw USDC units is a dust price", () => {
  assert.equal(dustPriced(0.000052), true);
  assert.equal(dustPriced(0.05), false); // STRK-class prices are read fine
  assert.equal(dustPriced(1), false);
  assert.equal(dustPriced(0), false);
});
test("value: re-priced, the $9 gap closes to the itemised costs; the fee line follows", () => {
  const r = { id: "ls+avnu", receive: "1663771709120075000000000", receiveDecimals: 18, outputUsd: 86.52, inputUsd: 99.97, feeUsd: 2.9, legs: [ls, avnu],
    breakdown: [{ label: "Platform fee (1%)", usd: 0.8739, kind: "fee" }, { label: "Layerswap bridge fee", usd: 0.0639, kind: "fee" }, { label: "Swap USDC → STARKPAD on Starknet (AVNU)", usd: 1.9402, kind: "swap" }, { label: "Starknet gas for that swap", usd: 0.0206, kind: "gas" }, { label: "Network gas for the deposit", usd: 0.0008, kind: "gas" }] };
  const v = revalueRoute(r, 0.00005887);
  assert.ok(Math.abs(v.outputUsd - 97.95) < 0.05, `out ${v.outputUsd}`);
  const unexplained = r.inputUsd - v.feeUsd - v.outputUsd;
  assert.ok(Math.abs(unexplained) < 1.5, `unexplained ${unexplained}`); // was $10.56
  assert.ok(Math.abs(v.breakdown[0].usd - 0.9894) < 0.002); // 1% of what the swap delivers, at the real price
  assert.equal(v.breakdown[1].usd, 0.0639); // the bridge's own fee is in USDC: untouched
  // a direct route (fee on the source chain, in USDC) keeps its fee line
  const d = revalueRoute({ ...r, legs: [ls, srcFee] }, 0.00005887);
  assert.equal(d.breakdown[0].usd, 0.8739);
});

// ── snap12 audit M2: the arrival swap's price protection, wired in components/starknet/bridgeInEngine.ts ──
const { arrivalPriceCheck, ARRIVAL_SLIPPAGE_BPS } = await import("../lib/starknet/payCross.ts");
test("arrival price check: within fee + slippage passes; a bigger move stops and asks", () => {
  const a = arrivalPlan(avnu, { before: 5_000_000n, now: 5_000_000n + 99_936_128n }); // the planned amount arrived
  const planned = BigInt(avnu.out);
  assert.equal(a.expectedOut, planned);
  // the same price as planned: fresh minimum = planned less the 1% bridge fee less 1% slippage -> ok
  const same = (planned * 9_900n / 10_000n) * 9_900n / 10_000n;
  assert.equal(arrivalPriceCheck(a, { minimum: same, feeBps: 100 }).ok, true);
  // 3% worse than planned -> not ok, with the gap reported
  const worse = arrivalPriceCheck(a, { minimum: same * 97n / 100n, feeBps: 100 });
  assert.equal(worse.ok, false);
  assert.ok(Math.abs(worse.movedPct - 3) < 0.01, String(worse.movedPct));
  // better than planned: ok
  assert.equal(arrivalPriceCheck(a, { minimum: planned, feeBps: 100 }).ok, true);
  // an unreadable fresh minimum (0) never passes silently
  assert.equal(arrivalPriceCheck(a, { minimum: 0n, feeBps: 100 }).ok, false);
  // a partial arrival scales the floor with what arrived
  const half = arrivalPlan(avnu, { before: 0n, now: 99_936_128n / 2n });
  assert.equal(arrivalPriceCheck(half, { minimum: same / 2n, feeBps: 100 }).ok, true);
  assert.equal(ARRIVAL_SLIPPAGE_BPS, 100);
});
test("engine: the arrival swap is checked against the plan and asks 'swap now / keep' before signing", async () => {
  const { readFileSync } = await import("node:fs");
  const eng = readFileSync(new URL("../components/starknet/bridgeInEngine.ts", import.meta.url), "utf8");
  const ui = readFileSync(new URL("../components/starknet/BridgeAny.tsx", import.meta.url), "utf8");
  const at = eng.indexOf("arrivalPriceCheck(ap");
  const sign = eng.slice(at).search(/executeStarknet\(conn!, (plan\.)?calls\)/);
  assert.ok(at > 0 && sign > 0, "checked before the swap is signed");
  assert.match(eng, /if \(!swap\) throw new Error\("__kept:"/);
  assert.match(ui, /data-moved-swap>Swap now</);
  assert.match(ui, /data-moved-keep>Keep \{run\.priceMoved\.sellSymbol\}</);
});

// ── snap12 audit L3: re-priced, the arrival swap's line carries what the amount lost (impact shown consistently) ──
test("value: a thin pool's impact stays visible after re-pricing (lines + output add up to the input)", async () => {
  const sw = { label: "Swap USDC → STARKPAD on Starknet (AVNU)", usd: 400, kind: "swap" };
  // $10,000 in, a thin pool: 100M tokens worth $7,000 at the pool's price before the trade
  const r = { id: "ls+avnu", receive: String(100_000_000n * 10n ** 18n), receiveDecimals: 18, outputUsd: 5_000, inputUsd: 10_000, feeUsd: 0, legs: [ls, avnu],
    breakdown: [{ label: "Platform fee (1%)", usd: 70, kind: "fee" }, { label: "Layerswap bridge fee", usd: 5, kind: "fee" }, sw, { label: "Starknet gas for that swap", usd: 0.02, kind: "gas" }] };
  const v = revalueRoute(r, 0.00007);
  assert.ok(Math.abs(v.outputUsd - 7_000) < 0.01);
  const taken = v.breakdown.filter((b) => b.kind === "fee" || b.kind === "swap").reduce((a, b) => a + b.usd, 0);
  assert.ok(Math.abs(r.inputUsd - v.outputUsd - taken) < 0.01, `unexplained ${r.inputUsd - v.outputUsd - taken}`);
  const swapLine = v.breakdown.find((b) => b.kind === "swap").usd;
  assert.ok(swapLine > 2_800, `impact shown: ${swapLine}`); // ~$2,900 lost to impact + pool fees, not the planner's $400
  assert.ok(v.feeUsd / r.inputUsd > 0.29, "the cost line sees it");
  // and the line under the quote names it as price impact, with advice that fits a thin market (smaller, not larger)
  const { bridgeCostNote } = await import("../lib/starknet/bridgeFeeShare.ts");
  const note = bridgeCostNote(r.inputUsd, v.breakdown);
  assert.equal(note.kind, "impact");
  assert.match(note.text, /price impact in a thin market\. A smaller amount or another coin loses less\.$/);
});

test("audit 2026-12-07 A3: a tiny move passes (the fill is compared, not the slipped minimum); a move past slippage stops", () => {
  const a = arrivalPlan(avnu, { before: 0n, now: 99_936_128n });
  const planned = a.expectedOut;
  const fill = (planned * 9_900n / 10_000n) * 9_999n / 10_000n; // 0.01% worse, after the 1% fee
  const min = fill * 9_900n / 10_000n;
  assert.equal(arrivalPriceCheck(a, { minimum: min, fill, feeBps: 100 }).ok, true);
  const bad = (planned * 9_900n / 10_000n) * 9_700n / 10_000n; // 3% worse
  assert.equal(arrivalPriceCheck(a, { minimum: bad * 9_900n / 10_000n, fill: bad, feeBps: 100 }).ok, false);
});
test("audit 2026-12-07 A4: 'Swap now' re-quote is refused below the minimum the user accepted", async () => {
  const { readFileSync } = await import("node:fs");
  const eng = readFileSync(new URL("../components/starknet/bridgeInEngine.ts", import.meta.url), "utf8");
  const at = eng.indexOf("plan = await quoteArrival();\n              if (big(plan.buy?.minimum) < chk.minimum)");
  const sign = eng.slice(at).search(/executeStarknet\(conn!, (plan\.)?calls\)/);
  assert.ok(at > 0 && sign > 0);
});
test("audit 2026-12-07 A5: re-pricing keeps the STRK gas top-up in outputUsd", async () => {
  const { revalueRoute } = await import("../lib/starknet/payCross.ts");
  const r = { receive: "1000000", receiveDecimals: 0, inputUsd: 60, outputUsd: 53.5, feeUsd: 0.52,
    legs: [{ ...ls, refuel: { amount: 10, symbol: "STRK", usd: 1.5 } }, avnu],
    breakdown: [{ label: "Gas on arrival: 10.000 STRK", usd: 1.5, kind: "convert" }] };
  const out = revalueRoute(r, 0.000058);
  assert.ok(Math.abs(out.outputUsd - (58 + 1.5)) < 1e-9, String(out.outputUsd));
});
