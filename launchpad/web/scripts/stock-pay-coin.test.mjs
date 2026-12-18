// Pay for an S- stock with STRK / ETH / USDT / WBTC in ONE signature (lib/starknet/stockPayCoin.ts,
// lib/client/stockPayCoin.ts, the TradeBox wiring): the flag is off by default; the swap's input is sized so its
// minimum covers the order; the browser refuses any swap that spends more than shown, pays anyone but the buyer,
// delivers anything but USDC or has a minimum under the order; and the combined call list (swap + the stock order)
// still signs on the STARKPad account with no sheet. Throwaway addresses; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

process.env.NEXT_PUBLIC_STARKPAD_ROUTER = "0x0888";
const S = await import("../lib/starknet/stockPayCoin.ts");
const P = await import("../lib/starknet/signPolicy.ts");
const L = await import("../lib/starknet/layerswap.ts");
const VP = await import("../lib/client/virtualSignPolicy.ts");
const EK = await import("../lib/starknet/ekubo.ts");
const AG = await import("../lib/starknet/aggregator.ts");
const C = await import("../lib/starknet/constants.ts");
const W = await import("../lib/starknet/payWith.ts");
const { AVNU_EXCHANGE } = await import("../lib/starknet/avnu.ts");
const RB = await import("../lib/starknet/stockRouteB.ts");

const BUYER = "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c";
const EVIL = "0x0666";
const USDC = C.USDC.address, STRK = C.STRK.address;
const FEE = RB.SN_FEE_WALLET;
const DEP = L.LAYERSWAP_SN_DEPOSIT_WALLETS[0], WATCHDOG = L.LAYERSWAP_SN_WATCHDOG, SEQ = 30_306_704n;
const E18 = 10n ** 18n;
const h = (n) => "0x" + BigInt(n).toString(16);
const u = (n) => [h(BigInt(n) & ((1n << 128n) - 1n)), h(BigInt(n) >> 128n)];
const call = (contract_address, entry_point, calldata) => ({ contract_address, entry_point, calldata });
const coin = S.payCoin("STRK");
const pol = () => VP.starkpadSignPolicy(BUYER);
const expect = (o = {}) => ({ buyer: BUYER, coin, maxIn: 100n * E18, need: 20_000_000n, contracts: pol().contracts, feeRecipients: pol().feeRecipients, ...o });
const refused = (calls, o, re) => assert.throws(() => S.checkPaySwap(calls, expect(o)), (e) => re.test(e.message) && /Nothing was signed\.$/.test(e.message));

// the planner's shapes, built with the app's own builders (lib/server/starknet/swap.ts): the app fee first, then the swap
const feeT = (raw, to = FEE, token = STRK) => call(token, "transfer", [to, ...u(raw)]);
const KEY = { token0: STRK, token1: USDC, fee: 0x20c49ba5e353f80000000000000000n, tickSpacing: 1000, extension: "0x0" };
const ekubo = (o = {}) => [feeT(o.fee ?? E18 / 2n), ...EK.swapCalls({ key: KEY, tokenIn: STRK, tokenOut: o.out ?? USDC, amountIn: o.in ?? 90n * E18, minOut: o.min ?? 20_100_000n, recipient: o.to ?? BUYER })];
const hop = { venue: "ekubo", pool: "0x0", tokenIn: STRK, tokenOut: USDC, params: ["0x1", "0x2"], id: "x", label: "x" };
const router = (o = {}) => [feeT(E18 / 2n), ...AG.routerCalls("0x0888", { tokenIn: STRK, amountIn: o.in ?? 90n * E18, tokenOut: o.out ?? USDC, minOut: o.min ?? 20_100_000n, recipient: o.to ?? BUYER, deadline: 1_900_000_000, paths: [{ amountIn: o.in ?? 90n * E18, hops: [hop] }] })];
const avnu = (o = {}) => {
  const amt = o.in ?? 90n * E18;
  return [
    call(STRK, "approve", [AVNU_EXCHANGE, ...u(o.approve ?? amt)]),
    call(AVNU_EXCHANGE, "multi_route_swap", [STRK, ...u(amt), o.out ?? USDC, ...u(20_300_000n), ...u(o.min ?? 20_100_000n), o.to ?? BUYER, h(o.bps ?? 100), o.feeTo ?? FEE, "0x0", "0x1", "0x2"]),
  ];
};

test("the switch is off unless NEXT_PUBLIC_STARKNET_STOCKS_PAY_COINS is exactly 1", () => {
  for (const v of [undefined, null, "", "0", "true", "yes", "2"]) assert.equal(S.payCoinsOn(v), false, String(v));
  assert.equal(S.payCoinsOn("1"), true);
  assert.equal(S.payCoinsOn(" 1 "), true);
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  assert.match(tb, /payCoinsOn\(process\.env\.NEXT_PUBLIC_STARKNET_STOCKS_PAY_COINS\)/, "the literal env name (Next inlines only that)");
});

test("the coins are the app's own core tokens; USDC first (no swap); STRK keeps the 5 STRK fee reserve", () => {
  assert.deepEqual(S.PAY_COINS.map((c) => c.key), ["USDC", "STRK", "ETH", "USDT", "WBTC"]);
  for (const c of S.PAY_COINS) {
    const k = C.CORE_TOKENS.find((t) => t.symbol === c.symbol);
    assert.ok(k, c.symbol);
    assert.equal(BigInt(k.address), BigInt(c.token), c.symbol);
    assert.equal(k.decimals, c.decimals, c.symbol);
  }
  assert.equal(S.PAY_USDC, C.USDC.address);
  assert.equal(S.needsSwap(S.payCoin("USDC")), false);
  assert.equal(S.needsSwap(coin), true);
  assert.equal(S.payCoin("nope").key, "USDC");
  assert.equal(S.STRK_KEEP_RAW, W.STRK_RESERVE_RAW);
  assert.equal(S.spendableOf(coin, 12n * E18), 7n * E18);
  assert.equal(S.spendableOf(coin, 3n * E18), 0n);
  assert.equal(S.spendableOf(S.payCoin("ETH"), 3n * E18), 3n * E18);
  assert.equal(S.spendableOf(coin, null), null);
});

test("sizing: the first guess is the dollar amount at the coin's price, plus the slippage and the pad", () => {
  // $20 of STRK at $0.20 = 100 STRK; with 0.5% slippage and the 0.3% pad: 100 / 0.992
  const g = S.guessIn(20_000_000n, coin, 0.2, 50);
  assert.ok(g >= 100n * E18 * 10_000n / 9_920n && g <= 100n * E18 * 10_000n / 9_920n + 2n, String(g));
  assert.equal(S.guessIn(20_000_000n, coin, null, 50), null);
  assert.equal(S.guessIn(20_000_000n, coin, 0, 50), null);
  assert.equal(S.guessIn(0n, coin, 0.2, 50), null);
  // no price: a reference swap of 1 STRK that gives 0.2 USDC sizes the same guess
  assert.equal(S.probeIn(coin), E18);
  assert.equal(S.probeIn(S.payCoin("ETH")), E18 / 1_000n);
  assert.equal(S.probeIn(S.payCoin("WBTC")), 1_000n);
  assert.equal(S.guessFromProbe(20_000_000n, E18, 200_000n, 50), g);
  assert.equal(S.guessFromProbe(20_000_000n, E18, 0n, 50), null);
});

test("sizing: rounds until the minimum covers the order and isn't far over it; refused when there is no price", async () => {
  // a planner at 0.199 USDC per STRK with 0.5% slippage and a little impact
  const plan = async (inRaw) => { const exp = (inRaw * 199_000n) / E18 - (inRaw / E18) * 10n; return { inRaw, expected: exp, minimum: (exp * 9_950n) / 10_000n }; };
  const need = 20_000_000n;
  for (const first of [50n * E18, 101n * E18, 400n * E18]) {
    let n = 0;
    const r = await S.sizePayIn(need, first, async (x) => { n++; return plan(x); });
    assert.ok(r.minimum >= need, `from ${first}: covers`);
    assert.ok(r.minimum * 10_000n <= need * BigInt(10_000 + S.OVER_BPS), `from ${first}: not far over`);
    assert.ok(n <= S.SIZE_ROUNDS);
  }
  await assert.rejects(S.sizePayIn(need, E18, async (inRaw) => ({ inRaw, expected: 0n, minimum: 0n })), /No price for this coin/);
  await assert.rejects(S.sizePayIn(need, E18, async () => ({ inRaw: 5n, expected: 1n, minimum: 1n })), /No price/, "an answer for another input is refused");
  // a price falling every round: after the last round, nothing that covers the need
  let px = 199_000n;
  await assert.rejects(S.sizePayIn(need, 100n * E18, async (inRaw) => { px = (px * 9n) / 10n; return { inRaw, expected: (inRaw * px) / E18, minimum: (inRaw * px) / E18 }; }), /moving too fast/);
  await assert.rejects(S.sizePayIn(0n, E18, plan), /Enter an amount/);
});

test("what the order spends: every USDC transfer and approval of the checked order, added up", () => {
  const order = [call(USDC, "transfer", [FEE, ...u(100_000n)]), call(USDC, "transfer", [DEP, ...u(19_900_000n)]), call(WATCHDOG, "watch", [h(SEQ)])];
  assert.equal(S.usdcSpentBy(order), 20_000_000n);
  // the ETH path: USDC approved to a swap, then an ETH deposit (not USDC)
  assert.equal(S.usdcSpentBy([call(USDC, "approve", [AVNU_EXCHANGE, ...u(5_000_000n)]), call(C.ETH.address, "transfer", [DEP, ...u(E18)])]), 5_000_000n);
  assert.throws(() => S.usdcSpentBy([call(USDC, "transfer_from", [BUYER, EVIL, ...u(1n)])]), /doesn't expect/);
});

test("the browser's check passes the planner's three swap shapes for this buyer", () => {
  for (const [name, calls] of [["pool", ekubo()], ["router", router()], ["aggregator", avnu()]]) {
    const r = S.checkPaySwap(calls, expect());
    assert.equal(r.minimum, 20_100_000n, name);
    assert.ok(r.spent > 0n && r.spent <= 100n * E18, name);
  }
  // a multihop through the pool router (transfer in, multihop, clear the output to the buyer, clear the input back)
  const mh = [call(STRK, "transfer", [C.EKUBO.router, ...u(90n * E18)]), call(C.EKUBO.router, "multihop_swap", ["0x1", "0x2"]), call(C.EKUBO.router, "clear_minimum_to_recipient", [USDC, ...u(20_000_000n), BUYER]), call(C.EKUBO.router, "clear", [STRK])];
  assert.equal(S.checkPaySwap(mh, expect()).minimum, 20_000_000n);
});

test("the browser's check refuses a swap that is not exactly coin -> USDC for this buyer, covering the order", () => {
  refused(ekubo({ to: EVIL }), {}, /pays someone else/);
  refused(router({ to: EVIL }), {}, /pays someone else/);
  refused(avnu({ to: EVIL }), {}, /pays someone else/);
  refused(ekubo({ min: 19_999_999n }), {}, /minimum is below/);
  refused(avnu({ min: 0n }), {}, /minimum is below/);
  refused(ekubo({ out: C.ETH.address }), {}, /doesn't deliver USDC/);
  refused(router(), { maxIn: 50n * E18 }, /spends more STRK than shown/);
  refused([feeT(E18, EVIL), ...router().slice(1)], {}, /isn't the swap/);
  refused([feeT(5n * E18), ...router().slice(1)], {}, /fee is above 2%/);
  refused(avnu({ feeTo: EVIL }), {}, /fee goes to a wallet/);
  refused(avnu({ bps: 101 }), {}, /fee goes to a wallet/);
  refused(avnu({ approve: 91n * E18 }), {}, /allowance behind/);
  refused(avnu({ approve: 89n * E18 }), {}, /more than it was allowed/);
  refused([call(STRK, "approve", [EVIL, ...u(E18)]), ...avnu().slice(1)], {}, /unknown contract/);
  refused([...ekubo(), call(EVIL, "drain", [])], {}, /doesn't recognize/);
  refused([...ekubo(), call(C.EKUBO.router, "clear_minimum_to_recipient", [USDC, ...u(1n), BUYER])], {}, /exactly one payout/);
  refused([...ekubo(), call(C.EKUBO.router, "clear", [USDC])], {}, /doesn't expect/);
  refused([call(STRK, "transfer_from", [BUYER, EVIL, ...u(1n)])], {}, /payment it can't read|doesn't expect/);
  refused(ekubo(), { coin: S.payCoin("USDC") }, /nothing to swap/);
  refused([], {}, /unusual number/);
  // the pool shape's payout through the aggregator's swap (paid into one, paid out of another)
  refused([call(STRK, "transfer", [C.EKUBO.router, ...u(E18)]), ...avnu().slice(0)], {}, /don't match/);
});

test("ONE transaction: the swap, then the stock order unchanged; the STARKPad account signs it with no sheet", () => {
  P.clearLayerswapExpect();
  const gross = 20_000_000n, { fee6, net6 } = RB.buySplit(gross);
  const order = [call(USDC, "transfer", [FEE, ...u(fee6)]), call(USDC, "transfer", [DEP, ...u(net6)]), call(WATCHDOG, "watch", [h(SEQ)])];
  assert.equal(S.usdcSpentBy(order), gross);
  for (const swap of [ekubo(), router(), avnu()]) {
    S.checkPaySwap(swap, expect({ need: S.usdcSpentBy(order) }));
    const all = S.withPaySwap(swap, order);
    assert.deepEqual(all.slice(swap.length), order, "the order's calls are not touched");
    P.expectLayerswapDeposit(BUYER, { token: USDC, raw: net6, to: DEP, sequence: SEQ, fee: fee6, feeToken: USDC });
    const r = P.reviewCalls(all, pol());
    assert.equal(r.auto, true, JSON.stringify(r.reviews.filter((x) => !x.ok).map((x) => `${x.entry}: ${x.why}`)));
    P.clearLayerswapExpect();
  }
});

test("TradeBox: the swap is checked after the order and before the wallet; nothing changes with the switch off", () => {
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  const verify = tb.indexOf("await verifyBuy("), pay = tb.lastIndexOf("await payCoinSwap("), check = tb.indexOf("usdcSpentBy(v.calls)"), sign = tb.indexOf("executeStarknet(conn, v.calls)");
  assert.ok(verify > 0 && check > verify && pay > check && sign > pay, "order checked, need read off it, swap sized + checked, then signed");
  assert.match(tb, /v = \{ \.\.\.v, calls: withPaySwap\(swap\.calls, v\.calls\) \}/);
  // the deposit the policy is told to expect is still read off the order's own calls, before the swap is put in front
  assert.ok(tb.indexOf("expectLayerswapDeposit(address") < tb.indexOf("withPaySwap(swap.calls, v.calls)"));
  // off: USDC, as before
  assert.match(tb, /const coin = PAY_COINS_ON && side === "buy" \? payCoin\(payKey\) : payCoin\("USDC"\);/);
  // no route, venue or bridge names, no emojis in what the new files show
  for (const f of ["lib/starknet/stockPayCoin.ts", "lib/client/stockPayCoin.ts"]) {
    // what can reach the screen: the sentences (internal names like the role keys have no spaces)
    const strings = (read(f).match(/(["`])(?:(?!\1).)*\1/g) ?? []).filter((x) => / /.test(x)).join(" ");
    assert.doesNotMatch(strings, /Ekubo|AVNU|Layerswap|Robinhood|Kyber|Hyperlane/i, f);
    assert.doesNotMatch(read(f), /\p{Extended_Pictographic}/u, f);
  }
});

test("owner 2026-12-16: the swap fee shows as its own row before signing, at the planner's own rate", () => {
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  const row = tb.indexOf('<Row k={`Swap fee (${f.pct})`} v={f.amount} testid="sn-stocks-b-swapfee" />');
  assert.ok(row > 0 && row > tb.indexOf("You pay in ${coin.symbol}") && row < tb.indexOf('data-testid="sn-stocks-b-go"'), "inside the quote, above the button");
  // the helper, lifted out of the file (it only needs fmtWei)
  const src = tb.slice(tb.indexOf("export function swapFeeView("), tb.indexOf("function Row("));
  const js = src.replace(/export function swapFeeView\([^\n]*\| null \{/, "function swapFeeView(s, c) {").replace(/\/\*\*[\s\S]*?\*\//g, "");
  const fmtWei = (raw, dp) => (Number(raw) / 10 ** dp).toString();
  const view = new Function("fmtWei", `${js}; return swapFeeView;`)(fmtWei);
  const strk = { symbol: "STRK", decimals: 18 };
  assert.deepEqual(view({ feeRaw: E18, feeOn: "input", inRaw: 100n * E18, expected: 20_000_000n }, strk), { pct: "1%", amount: "1 STRK" });
  assert.deepEqual(view({ feeRaw: E18 / 2n, feeOn: "input", inRaw: 100n * E18, expected: 20_000_000n }, strk), { pct: "0.5%", amount: "0.5 STRK" });
  assert.deepEqual(view({ feeRaw: 202_020n, feeOn: "output", inRaw: 100n * E18, expected: 20_000_000n }, strk), { pct: "1%", amount: "0.20202 USDC" });
  assert.equal(view({ feeRaw: 0n, feeOn: null, inRaw: 100n * E18, expected: 20_000_000n }, strk), null);
});
