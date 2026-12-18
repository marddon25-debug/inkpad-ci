// STARKPad stock liquidity (lib/starknet/stockLiquidity.ts, components/starknet/stockLiquidity/**,
// app/(site)/starknet/stocks/liquidity, app/api/starknet/stock-liquidity): the pool key and price math both ways round,
// ranges on the grid, the pair for a deposit and its minimum, the guard that refuses a deposit at a wrong price, the
// exact calls a wallet signs (nothing approved, nothing sent anywhere but the pool venue, every payout to the caller),
// the "USDC only" split after the buy's fees, the fee and price-move numbers, the decoders, and the gate: dark unless
// its own flag is on, owner-only while the stocks are in owner preview. Also: the new files name no provider.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.NEXT_PUBLIC_STARKNET_STOCKS_B;
delete process.env.NEXT_PUBLIC_STARKNET_STOCKS_LP;

const L = await import("../lib/starknet/stockLiquidity.ts");
const G = await import("../components/starknet/stockLiquidity/gate.ts");
const RB = await import("../lib/starknet/stockRouteB.ts");
const { EKUBO, USDC } = await import("../lib/starknet/constants.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SHIPPED = JSON.parse(read("lib/starknet/stockRouteB.json"));

// S-AAPL sorts ABOVE USDC (USDC is token0), a made-up low address sorts below it: both orders are exercised.
const HI = { ticker: "AAPL", symbol: "S-AAPL", sToken: SHIPPED.stocks.AAPL.sToken, decimals: 18 };
const LO = { ticker: "LOW", symbol: "S-LOW", sToken: "0x0abc", decimals: 18 };
const near = (a, b, rel = 1e-6) => assert.ok(Math.abs(a - b) <= Math.abs(b) * rel, `${a} vs ${b}`);
const ME = "0x0123456789abcdef";

test("pool key: tokens sorted by address, the 0.3% shape (owner 2026-12-16), no extension; the shipped stock sorts as the chain showed", () => {
  assert.equal(L.stockIsToken0(HI.sToken), false, "read on chain 2026-12-15: USDC is token0 for S-AAPL");
  assert.equal(L.stockIsToken0(LO.sToken), true);
  for (const s of [HI, LO]) {
    const k = L.stockPoolKey(s.sToken);
    assert.ok(BigInt(k.token0) < BigInt(k.token1));
    assert.deepEqual([k.fee, k.tickSpacing, k.extension], [1020847100762815390390123822295304634n, 5982, "0x0"]);
    assert.equal(L.keyFelts(k).length, 5);
  }
  for (const s of Object.values(SHIPPED.stocks)) assert.ok(L.stockPoolKey(s.sToken), s.symbol);
});

test("prices: dollars per share to the pool's raw price and back, both token orders; sqrt ratio decoding", () => {
  for (const s of [HI, LO]) for (const usd of [0.5, 187.42, 5123.9]) {
    near(L.usdOfRawPrice(L.rawPriceOfUsd(usd, s), s), usd);
    near(L.usdOfRawPrice(L.rawOfTick(L.openingTick(usd, s)), s), usd, 1e-6 * 2);
  }
  // stock first: raw price = USDC units per stock unit = usd * 1e-12
  near(L.rawPriceOfUsd(200, LO), 200e-12);
  near(L.rawPriceOfUsd(200, HI), 1 / 200e-12);
  near(L.rawOfSqrtRatio(2n ** 128n * 3n), 9);
  assert.equal(L.rawOfSqrtRatio(0n), 0);
  assert.throws(() => L.openingTick(0, HI));
  assert.throws(() => L.openingTick(NaN, HI));
});

test("ranges: on the grid, never narrower than asked, the price inside, full range at the grid's ends", () => {
  for (const s of [HI, LO]) {
    for (const id of ["tight", "wide"]) {
      const r = L.RANGES[id], b = L.rangeBounds(200, id, s);
      assert.ok(b.lower % L.LP_TICK_SPACING === 0 && b.upper % L.LP_TICK_SPACING === 0);
      assert.ok(b.lower < b.upper);
      assert.ok(b.lowUsd <= 200 * (1 - r.down) * 1.000001 && b.highUsd >= 200 * (1 + r.up) * 0.999999, `${id}: ${b.lowUsd}..${b.highUsd}`);
      assert.ok(b.lowUsd > 200 * (1 - r.down) * 0.97 && b.highUsd < 200 * (1 + r.up) * 1.03, "at most one grid step wider");
      const t = L.openingTick(200, s);
      assert.ok(b.lower < t && t < b.upper);
    }
    const f = L.rangeBounds(200, "full", s);
    assert.equal(f.lower, -f.upper); assert.ok(f.upper % L.LP_TICK_SPACING === 0); assert.equal(f.lowUsd, null);
    assert.ok(f.upper <= 88722883 && f.upper > 88722883 - L.LP_TICK_SPACING);
  }
  assert.throws(() => L.rangeBounds(0, "wide", HI));
  assert.deepEqual(L.boundsFelts({ lower: -19802, upper: 39604 }), ["0x4d5a", "0x1", "0x9ab4", "0x0"]);
});

test("pair: one side typed, the other follows the price; value split matches; liquidity and amounts agree; a minimum is always set", () => {
  for (const s of [HI, LO]) {
    const bounds = L.rangeBounds(200, "wide", s);
    const p = L.pairPlan({ stock: s, priceUsd: 200, bounds, usdcRaw: 1_000_000_000n }); // 1,000 USDC
    assert.equal(p.usdcRaw, 1_000_000_000n, "the typed side is sent exactly");
    const stockUsd = (Number(p.stockRaw) / 1e18) * 200;
    assert.ok(stockUsd > 300 && stockUsd < 3000, `stock side ${stockUsd}`);
    near(p.stockShare, stockUsd / (stockUsd + 1000), 1e-9);
    // the two amounts make (to float precision) the liquidity the plan names
    near(L.liquidityFor(Number(p.amount0), Number(p.amount1), L.rawPriceOfUsd(200, s), bounds), Number(p.liquidity), 1e-6);
    assert.equal(p.minLiquidity, (p.liquidity * 9900n) / 10000n);
    assert.ok(p.minLiquidity > 0n);
    assert.equal(L.stockIsToken0(s.sToken) ? p.amount0 : p.amount1, p.stockRaw);
    // typing the stock side gives the same pair back
    const q = L.pairPlan({ stock: s, priceUsd: 200, bounds, stockRaw: p.stockRaw });
    near(Number(q.usdcRaw), 1e9, 1e-6);
    // full range at the same price: equal value on both sides
    near(L.pairPlan({ stock: s, priceUsd: 200, bounds: L.rangeBounds(200, "full", s), usdcRaw: 1_000_000_000n }).stockShare, 0.5, 1e-6);
    // a wider tolerance lowers only the minimum
    assert.equal(L.pairPlan({ stock: s, priceUsd: 200, bounds, usdcRaw: 10n ** 9n, slippageBps: 300 }).minLiquidity, (p.liquidity * 9700n) / 10000n);
    assert.throws(() => L.pairPlan({ stock: s, priceUsd: 200, bounds, usdcRaw: 10n ** 9n, slippageBps: 0 }));
    assert.throws(() => L.pairPlan({ stock: s, priceUsd: 200, bounds }));
    assert.throws(() => L.pairPlan({ stock: s, priceUsd: 200, bounds, usdcRaw: 0n }));
    // price above the range: the range holds only USDC there, so a stock amount can't size it
    const below = L.rangeBounds(100, "tight", s);
    assert.throws(() => L.pairPlan({ stock: s, priceUsd: 200, bounds: below, stockRaw: 10n ** 18n }), /only USDC/);
    assert.equal(L.pairPlan({ stock: s, priceUsd: 200, bounds: below, usdcRaw: 10n ** 9n }).stockRaw, 0n);
  }
});

test("guard: no deposit without a read pool, a market price, a pool price near the market, an amount and the balances", () => {
  const bounds = L.rangeBounds(200, "wide", HI), plan = L.pairPlan({ stock: HI, priceUsd: 200, bounds, usdcRaw: 10n ** 9n });
  const ok = { pool: { initialized: true, priceUsd: 200, liquidity: 5n }, marketUsd: 201, plan, stockBal: plan.stockRaw, usdcBal: plan.usdcRaw };
  assert.equal(L.depositProblem(ok), null);
  assert.equal(L.depositProblem({ ...ok, pool: { initialized: false, priceUsd: null, liquidity: 0n } }), null, "a pool nobody opened: the deposit opens it at the market price");
  assert.match(L.depositProblem({ ...ok, pool: null }), /read the pool/);
  assert.match(L.depositProblem({ ...ok, marketUsd: null }), /market price/);
  assert.match(L.depositProblem({ ...ok, pool: { initialized: false, priceUsd: null, liquidity: 0n }, marketUsd: null }), /market price/, "never opened blind");
  assert.match(L.depositProblem({ ...ok, marketUsd: 204 }), /away from the market price/);
  assert.equal(L.depositProblem({ ...ok, marketUsd: 203 }), null, "1.48% is inside the 1.5% bar");
  assert.match(L.depositProblem({ ...ok, pool: { initialized: true, priceUsd: null, liquidity: 5n } }), /pool's price/);
  assert.match(L.depositProblem({ ...ok, plan: null }), /amount/);
  assert.match(L.depositProblem({ ...ok, stockBal: null }), /balances/, "an unread balance is not zero and not enough");
  assert.match(L.depositProblem({ ...ok, stockBal: plan.stockRaw - 1n }), /enough of the stock/);
  assert.match(L.depositProblem({ ...ok, usdcBal: plan.usdcRaw - 1n }), /enough USDC/);
  assert.equal(L.priceGapBps(203, 200), 150); assert.equal(L.priceGapBps(null, 200), null); assert.equal(L.priceGapBps(200, 0), null);
  assert.equal(L.MAX_PRICE_GAP_BPS, 150);
});

test("calls: add = (open if new) + two transfers to the venue + one mint with a minimum; no approvals, no other address", () => {
  for (const s of [HI, LO]) {
    const key = L.stockPoolKey(s.sToken), bounds = L.rangeBounds(200, "wide", s), plan = L.pairPlan({ stock: s, priceUsd: 200, bounds, usdcRaw: 10n ** 9n });
    const calls = L.addLiquidityCalls({ key, bounds, plan, openAtTick: null });
    assert.deepEqual(calls.map((c) => c.entry_point), ["transfer", "transfer", "mint_and_deposit_and_clear_both"]);
    assert.deepEqual(calls.map((c) => BigInt(c.contract_address)), [BigInt(key.token0), BigInt(key.token1), BigInt(EKUBO.positions)]);
    for (const c of calls.slice(0, 2)) assert.equal(c.calldata[0], EKUBO.positions, "tokens go only to the venue's Positions contract");
    assert.equal(BigInt(calls[0].calldata[1]), plan.amount0); assert.equal(BigInt(calls[1].calldata[1]), plan.amount1);
    const mint = calls[2].calldata;
    assert.equal(mint.length, 5 + 4 + 1);
    assert.deepEqual(mint.slice(0, 5), L.keyFelts(key)); assert.deepEqual(mint.slice(5, 9), L.boundsFelts(bounds));
    assert.equal(BigInt(mint[9]), plan.minLiquidity);
    // a pool nobody opened: opened first, at the market tick, by the "maybe" entry (a pool someone opened meanwhile is kept, and the minimum still guards the price)
    const first = L.addLiquidityCalls({ key, bounds, plan, openAtTick: L.openingTick(200, s) });
    assert.equal(first.length, 4);
    assert.deepEqual([BigInt(first[0].contract_address), first[0].entry_point], [BigInt(EKUBO.core), "maybe_initialize_pool"]);
    assert.equal(first[0].calldata.length, 7);
    for (const c of first) assert.ok(!/approve|allowance|transfer_from/.test(c.entry_point));
    assert.throws(() => L.addLiquidityCalls({ key, bounds, plan: { ...plan, minLiquidity: 0n } }), /minimum/);
    assert.throws(() => L.addLiquidityCalls({ key, bounds, plan: { amount0: 0n, amount1: 0n, minLiquidity: 1n } }));
  }
});

test("calls: remove and collect go to the venue only, name the position, and an exit signs minimums", () => {
  const key = L.stockPoolKey(HI.sToken), bounds = { lower: -19802 * 3, upper: 19802 * 4 };
  const [w] = L.removeLiquidityCalls({ id: 77n, key, bounds, liquidity: 1000n, min0: 5n, min1: 6n });
  assert.deepEqual([w.contract_address, w.entry_point], [EKUBO.positions, "withdraw"]);
  assert.deepEqual(w.calldata, ["0x4d", ...L.keyFelts(key), ...L.boundsFelts(bounds), "0x3e8", "0x5", "0x6", "0x1"]);
  assert.throws(() => L.removeLiquidityCalls({ id: 77n, key, bounds, liquidity: 0n, min0: 0n, min1: 0n }));
  assert.throws(() => L.removeLiquidityCalls({ id: 0n, key, bounds, liquidity: 1n, min0: 0n, min1: 0n }));
  const [c] = L.collectFeesCalls({ id: 77n, key, bounds });
  assert.deepEqual([c.contract_address, c.entry_point, c.calldata.length], [EKUBO.positions, "collect_fees", 10]);
  assert.deepEqual(L.exitMinimums(10_000n, 20_000n), { min0: 9_900n, min1: 19_800n });
  assert.deepEqual(L.exitMinimums(10_000n, 20_000n, { num: 1n, den: 2n }, 50), { min0: 4_975n, min1: 9_950n });
});

test("buy cost: read from the route's own config and constant, never a copy; the band follows it", () => {
  const cfg = RB.parseRouteBConfig(SHIPPED).config;
  const c = L.stockCosts(cfg);
  assert.deepEqual(c, { buyFeeBps: cfg.feeBps + RB.BUY_EXTRA_FEE_BPS, buyFlatUsd: Number(cfg.keeperFee.buy) / 1e6, sellFeeBps: cfg.feeBps, sellFlatUsd: Number(cfg.keeperFee.sell) / 1e6 });
  assert.deepEqual(L.stockCosts({ feeBps: 50, keeperFee: { buy: 250_000n, sell: 100_000n } }), { buyFeeBps: 50 + RB.BUY_EXTRA_FEE_BPS, buyFlatUsd: 0.25, sellFeeBps: 50, sellFlatUsd: 0.1 });
  assert.deepEqual(L.arbBandPct({ buyFeeBps: 300, buyFlatUsd: 0.25, sellFeeBps: 50, sellFlatUsd: 0.1 }), { above: 3.3, below: 0.8 });
  assert.deepEqual(L.arbBandPct({ buyFeeBps: 50, buyFlatUsd: 0.25, sellFeeBps: 50, sellFlatUsd: 0.1 }), { above: 0.8, below: 0.8 });
  const src = read("lib/starknet/stockLiquidity.ts");
  assert.match(src, /import \{ BUY_EXTRA_FEE_BPS \} from "\.\/stockRouteB"/);
  assert.ok(!/ZAP_BUY_FEE_BPS|= 300;/.test(src), "no fee number of its own");
});

test("USDC only: the split lands in the range's ratio after the buy's fee and flat fee; the cost is said; under the minimum is flagged", () => {
  for (const costs of [{ buyFeeBps: 300, buyFlatUsd: 0.25 }, { buyFeeBps: 50, buyFlatUsd: 0.25 }, { buyFeeBps: 0, buyFlatUsd: 0 }]) {
    const f = costs.buyFeeBps / 10_000, z = L.zapPlan({ totalUsd: 1000, stockShare: 0.5, costs });
    near(z.buyUsd + z.keepUsd, 1000);
    near(z.stockUsd, z.keepUsd, 1e-9); // 50/50 by value after fees
    near(z.stockUsd, (z.buyUsd - costs.buyFlatUsd) * (1 - f));
    near(z.costUsd + 1, z.buyUsd - z.stockUsd + 1);
    assert.equal(z.underMin, false);
    const skew = L.zapPlan({ totalUsd: 1000, stockShare: 0.7, costs });
    near(skew.stockUsd / (skew.stockUsd + skew.keepUsd), 0.7, 1e-9);
  }
  const at3 = L.zapPlan({ totalUsd: 1000, stockShare: 0.5, costs: { buyFeeBps: 300, buyFlatUsd: 0.25 } }), atHalf = L.zapPlan({ totalUsd: 1000, stockShare: 0.5, costs: { buyFeeBps: 50, buyFlatUsd: 0.25 } });
  assert.ok(at3.costPct > 1.5 && at3.costPct < 1.6, `about half of 3%: ${at3.costPct}`);
  assert.ok(atHalf.costPct > 0.25 && atHalf.costPct < 0.3, `about half of 0.5%: ${atHalf.costPct}`);
  const costs = { buyFeeBps: 50, buyFlatUsd: 0.25 };
  assert.equal(L.zapPlan({ totalUsd: 20, stockShare: 0.5, minBuyUsd: 15, costs }).underMin, true);
  assert.deepEqual(L.zapPlan({ totalUsd: 100, stockShare: 0, costs }), { buyUsd: 0, keepUsd: 100, stockUsd: 0, costUsd: 0, costPct: 0, underMin: false });
  assert.equal(L.zapPlan({ totalUsd: 100, stockShare: 1, costs }).keepUsd, 0);
  assert.throws(() => L.zapPlan({ totalUsd: 0, stockShare: 0.5, costs }));
  assert.throws(() => L.zapPlan({ totalUsd: 10, stockShare: 1.2, costs }));
  assert.throws(() => L.zapPlan({ totalUsd: 10, stockShare: 0.5, costs: { buyFeeBps: 10_000, buyFlatUsd: 0 } }));
});

test("Stocks page hand-off: the buy link carries the stock and the amount; the box takes only a plain dollar number, once", () => {
  assert.equal(L.buyLink("AAPL", 503.401), "/starknet/stocks?stock=AAPL&amount=503.41");
  assert.equal(L.buyLink("AAPL", 0), "/starknet/stocks?stock=AAPL");
  assert.equal(L.prefillBuyAmount("?stock=AAPL&amount=503.41"), "503.41");
  assert.equal(L.prefillBuyAmount(new URL("https://x" + L.buyLink("NVDA", 25)).search), "25.00");
  for (const bad of ["", null, "?amount=", "?amount=0", "?amount=-5", "?amount=1e9", "?amount=5,000", "?amount=12.1234567", "?amount=99999999999", "?amount=<b>", "?amount=0x10", "?stock=AAPL"]) assert.equal(L.prefillBuyAmount(bad), null, String(bad));
  const box = read("components/starknet/stocks/TradeBox.tsx"), tab = read("components/starknet/stocks/StocksB.tsx");
  assert.match(box, /const a = prefillBuyAmount\(location\.search\);\s+if \(!a\) return;\s+setSide\("buy"\); setText\(a\);/);
  assert.match(box, /searchParams\.delete\("amount"\)/, "read once: the address is cleaned so switching stocks doesn't fill it again");
  assert.match(tab, /\{STOCKS_LP_ON && <Link href="\/starknet\/stocks\/liquidity"/, "the link shows only while the liquidity flag is on");
});

test("earnings: fees = volume x 0.3% x share; the volume a pool needs for 10% a year; days to earn a cost back", () => {
  assert.equal(L.dailyFeesUsd(10_000, 0.25), 7.5);
  assert.equal(L.dailyFeesUsd(10_000, 2), 30, "a share is capped at the whole pool");
  assert.equal(L.dailyFeesUsd(-5, 0.5), 0);
  near(L.volumeForApr(10_000, 10), 913.24, 1e-4); // 9.13% of the pool, every day
  near(L.volumeForApr(10_000, 10, 1), 273.97, 1e-4);
  assert.equal(L.shareOfPool(100n, 300n), 0.25); assert.equal(L.shareOfPool(100n, 0n), 1); assert.equal(L.shareOfPool(100n, null), null); assert.equal(L.shareOfPool(0n, 5n), null);
  assert.equal(L.daysToEarnBack(15, 0.5), 30); assert.equal(L.daysToEarnBack(15, 0), null);
});

test("price moves: never better than holding, zero at the start price, the textbook number at full range, worse in a tighter range", () => {
  for (const s of [HI, LO]) {
    const full = L.rangeBounds(200, "full", s), wide = L.rangeBounds(200, "wide", s), tight = L.rangeBounds(200, "tight", s);
    near(L.divergence({ stock: s, bounds: full, startUsd: 200, nowUsd: 200 }).lossPct + 1, 1, 1e-9);
    near(L.divergence({ stock: s, bounds: full, startUsd: 200, nowUsd: 400 }).lossPct, -5.719, 1e-3); // 2*sqrt(2)/3 - 1
    near(L.divergence({ stock: s, bounds: full, startUsd: 200, nowUsd: 100 }).lossPct, -5.719, 1e-3);
    for (const m of [0.5, 0.75, 1.25, 1.5, 2]) {
      const f = L.divergence({ stock: s, bounds: full, startUsd: 200, nowUsd: 200 * m }).lossPct, w = L.divergence({ stock: s, bounds: wide, startUsd: 200, nowUsd: 200 * m }).lossPct, t = L.divergence({ stock: s, bounds: tight, startUsd: 200, nowUsd: 200 * m }).lossPct;
      assert.ok(f < 0 && w < f && t < w, `x${m}: full ${f}, wide ${w}, tight ${t}`);
    }
  }
});

test("decoders: pool price (0 = never opened), a position, and a malformed answer is null, never zero", () => {
  assert.deepEqual(L.decodePoolPrice(["0x0", "0x0", "0x0", "0x0"]), { sqrtRatio: 0n, tick: 0, initialized: false }, "the live answer for S-AAPL / USDC on 2026-12-15");
  assert.deepEqual(L.decodePoolPrice(["0x5", "0x2", "0x4d5a", "0x1"]), { sqrtRatio: 5n + (2n << 128n), tick: -19802, initialized: true });
  for (const bad of [null, [], ["0x1", "0x0", "0x1"], ["0x1", "0x0", "zz", "0x0"], ["0x1", "0x0", "0xffffffffffff", "0x0"]]) assert.equal(L.decodePoolPrice(bad), null);
  const p = L.decodePosition(["0x5", "0x2", "0x4d5a", "0x0", "0x64", "0xa", "0xb", "0x1", "0x2"]);
  assert.deepEqual([p.liquidity, p.amount0, p.amount1, p.fees0, p.fees1, p.tick], [100n, 10n, 11n, 1n, 2n, 19802]);
  assert.equal(L.decodePosition(["0x5", "0x2", "0x4d5a", "0x0", "0x64", "0xa", "0xb", "0x1"]), null);
});

test("minted position: read from the NFT's own Transfer to the user (fields in keys or in data); anything else is null", () => {
  const nft = EKUBO.positionsNft, T = "0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";
  assert.equal(L.mintedPositionId([{ from_address: nft, keys: [T], data: ["0x0", ME, "0x2a", "0x0"] }], ME), 42n);
  assert.equal(L.mintedPositionId([{ from_address: nft, keys: [T, "0x0", ME, "0x2a", "0x0"], data: [] }], ME), 42n);
  assert.equal(L.mintedPositionId([{ from_address: "0x123", keys: [T], data: ["0x0", ME, "0x2a", "0x0"] }], ME), null, "another contract's event");
  assert.equal(L.mintedPositionId([{ from_address: nft, keys: [T], data: ["0x0", "0x999", "0x2a", "0x0"] }], ME), null, "minted to someone else");
  assert.equal(L.mintedPositionId([{ from_address: nft, keys: [T], data: ["0x7", ME, "0x2a", "0x0"] }], ME), null, "a transfer, not a mint");
  assert.equal(L.mintedPositionId([{ from_address: nft, keys: [T], data: ["0x0", ME, "0x0", "0x0"] }], ME), null);
  assert.equal(L.mintedPositionId(null, ME), null); assert.equal(L.mintedPositionId([{}], "nope"), null);
});

test("saved positions: only well formed ones are kept, no duplicates, and the API's query round-trips", () => {
  const a = { id: "42", ticker: "AAPL", lower: -19802, upper: 19802 }, b = { id: "43", ticker: "NVDA", lower: 0, upper: 39604 };
  assert.deepEqual(L.parseSaved(JSON.stringify([a, a, { ...b, id: "x" }, { ...b, lower: 5, upper: 5 }, { ...b, ticker: "<script>" }, null, b])), [a, b]);
  assert.deepEqual(L.parseSaved("not json"), []); assert.deepEqual(L.parseSaved(null), []);
  assert.deepEqual(L.withSaved([a], b), [b, a]); assert.deepEqual(L.withSaved([a, b], a), [a, b]); assert.deepEqual(L.withSaved([a], { ...b, id: "-1" }), [a]);
  assert.equal(L.positionsParam([a, b]), "42:AAPL:-19802:19802,43:NVDA:0:39604");
  assert.deepEqual(L.parsePositionsParam(L.positionsParam([a, b])), [a, b]);
  assert.deepEqual(L.parsePositionsParam("junk,1:AAPL:9:1,"), []);
  assert.equal(L.parsePositionsParam(Array.from({ length: 40 }, (_, i) => `${i + 1}:AAPL:0:19802`).join(",")).length, 20);
  assert.equal(L.savedKey("0x00AB"), "starkpad:s-stock-lp:v1:0xab");
});

test("price status: market, pool and gap in plain words; in line up to 1.5%, off beyond it, never a guess when a read is missing", () => {
  const pool = (priceUsd, liquidity = 5n) => ({ initialized: true, priceUsd, liquidity });
  assert.deepEqual(L.priceStatus(null, 200).level, "unknown");
  assert.deepEqual(L.priceStatus(pool(200), null).level, "unknown");
  assert.deepEqual(L.priceStatus(pool(null), 200).level, "unknown");
  assert.equal(L.priceStatus({ initialized: false, priceUsd: null, liquidity: 0n }, 200).level, "new");
  const same = L.priceStatus(pool(200.05), 200);
  assert.deepEqual([same.level, same.gapBps, same.text], ["inline", 3, "In line with the market price."]);
  const near = L.priceStatus(pool(202), 200);
  assert.deepEqual([near.level, near.gapBps, near.text], ["inline", 100, "In line: 1.00% above the market price."]);
  const off = L.priceStatus(pool(190), 200);
  assert.deepEqual([off.level, off.gapBps, off.text], ["off", 500, "5.0% below the market price."]);
  assert.ok(off.signedPct < 0 && near.signedPct > 0);
  assert.equal(L.priceStatus(pool(203.1), 200).level, "off", "the same 1.5% bar as the deposit guard");
  
});

test("empty pool at a wrong price: only a pool read as holding exactly nothing is reset, and the deposit then sets the price itself", () => {
  const off = { initialized: true, priceUsd: 900, liquidity: 0n };
  assert.equal(L.needsPriceReset(off, 200), true);
  assert.equal(L.needsPriceReset({ ...off, priceUsd: null }, 200), true, "an empty pool whose price can't be read is set too");
  assert.equal(L.needsPriceReset({ ...off, liquidity: 1n }, 200), false, "a pool with any liquidity is only moved by real trades");
  assert.equal(L.needsPriceReset({ ...off, liquidity: null }, 200), false, "unknown liquidity is not zero");
  assert.equal(L.needsPriceReset({ ...off, priceUsd: 201 }, 200), false, "already in line");
  assert.equal(L.needsPriceReset({ initialized: false, priceUsd: null, liquidity: 0n }, 200), false, "never opened: it is opened, not reset");
  assert.equal(L.needsPriceReset(off, null), false, "no market price, no reset");
  assert.equal(L.needsPriceReset(null, 200), false);
  for (const s of [HI, LO]) {
    const key = L.stockPoolKey(s.sToken), bounds = L.rangeBounds(200, "wide", s);
    const plan = L.pairPlan({ stock: s, priceUsd: 200, bounds, usdcRaw: 10n ** 9n, slippageBps: L.RESET_SLIPPAGE_BPS });
    assert.equal(plan.minLiquidity, (plan.liquidity * 9990n) / 10000n, "a reset deposit signs a 0.1% tolerance");
    // the guard lets the deposit through (it would refuse the same gap on a pool that holds liquidity)
    const g = { marketUsd: 200, plan, stockBal: plan.stockRaw, usdcBal: plan.usdcRaw };
    assert.equal(L.depositProblem({ ...g, pool: off, resetFree: true }), null);
    assert.match(L.depositProblem({ ...g, pool: off }), /Checking/, "not until the chain says the move trades nothing");
    assert.match(L.depositProblem({ ...g, pool: off, resetFree: null }), /Checking/);
    assert.match(L.depositProblem({ ...g, pool: off, resetFree: false }), /holds liquidity away/, "zero liquidity at the price is not zero liquidity everywhere");
    assert.match(L.depositProblem({ ...g, pool: { ...off, liquidity: 1n } }), /away from the market price/);
    assert.match(L.depositProblem({ ...g, pool: { ...off, liquidity: null } }), /away from the market price/);
    for (const fromUsd of [900, 20]) {
      const from = L.rawPriceOfUsd(fromUsd, s), to = L.rawPriceOfUsd(200, s);
      const c = L.priceResetCall({ key, fromRaw: from, toRaw: to });
      assert.deepEqual([c.contract_address, c.entry_point, c.calldata.length], [EKUBO.router, "swap", 5 + 2 + 1 + 1 + 2]);
      const limit = BigInt(c.calldata[5]) + (BigInt(c.calldata[6]) << 128n);
      near(L.rawOfSqrtRatio(limit), to, 1e-9);
      assert.equal(c.calldata[7], "0x0");
      assert.equal(BigInt(c.calldata[8]), BigInt(from > to ? key.token0 : key.token1), "the side whose sale moves the price toward the market");
      assert.deepEqual(c.calldata.slice(9), ["0x1", "0x0"], "one base unit: nothing to trade against, the price just moves");
      const calls = L.addLiquidityCalls({ key, bounds, plan, reset: c });
      assert.deepEqual(calls.map((x) => x.entry_point), ["swap", "transfer", "transfer", "mint_and_deposit_and_clear_both"]);
      // no token is ever sent to the router: if the pool holds liquidity after all, the swap can't be paid and everything reverts
      assert.ok(!calls.some((x) => x.entry_point === "transfer" && BigInt(x.calldata[0]) === BigInt(EKUBO.router)));
      assert.throws(() => L.addLiquidityCalls({ key, bounds, plan, reset: c, openAtTick: 5 }), /never both/);
    }
  }
  // the chain's own answer (read live 2026-12-15 on a pool with nothing at its price but a position further up: not free)
  assert.equal(L.moveIsFree(["0x32d9af59da1aedf8d666e36", "0x1", "0x5528706d78682fea5d1c9", "0x0"]), false);
  assert.equal(L.moveIsFree(["0x0", "0x0", "0x0", "0x0"]), true); assert.equal(L.moveIsFree(["0x0", "0x1", "0x0", "0x0"]), true);
  assert.equal(L.moveIsFree(["0x0", "0x0", "0x1", "0x0"]), false);
  for (const bad of [null, [], ["0x0", "0x0", "0x0"], ["0x0", "0x0", "zz", "0x0"]]) assert.equal(L.moveIsFree(bad), null);
  assert.throws(() => L.sqrtRatioOfRaw(0)); assert.throws(() => L.sqrtRatioOfRaw(1e-60)); assert.throws(() => L.sqrtRatioOfRaw(1e60));
  near(L.rawOfSqrtRatio(L.sqrtRatioOfRaw(200e-12)), 200e-12, 1e-12);
});

test("positions list: the venue's public list is filtered to OUR pools (pair, fee, spacing, no extension) and joined with the browser's", () => {
  const k = L.stockPoolKey(HI.sToken), hex = (v) => "0x" + BigInt(v).toString(16);
  const row = (o = {}) => ({ id: "0x2a", pool_key: { token0: k.token0, token1: k.token1, fee: hex(k.fee), tick_spacing: hex(k.tickSpacing), extension: "0x0", ...(o.key ?? {}) }, bounds: { lower: -19802, upper: 39604 }, liquidity: "5", ...o.row });
  const stocks = [HI, LO];
  assert.deepEqual(L.indexedPositions({ data: [row()] }, stocks), [{ id: "42", ticker: "AAPL", lower: -19802, upper: 39604 }]);
  assert.equal(hex(k.fee), "0xc49ba5e353f7ced916872b020c49ba", "0.3% in the venue's 128-bit spelling");
  for (const bad of [{ key: { fee: "0x1" } }, { key: { fee: "0x28f5c28f5c28f5c28f5c28f5c28f5c2", tick_spacing: "0x4d5a" } }, // a 1% pool of the same pair is not ours
     { key: { tick_spacing: "0x3e8" } }, { key: { extension: "0x5" } }, { key: { token1: "0x999" } }, { row: { bounds: { lower: 5, upper: 5 } } }, { row: { id: "zz" } }, { row: { pool_key: null } }])
    assert.deepEqual(L.indexedPositions({ data: [row(bad)] }, stocks), [], JSON.stringify(bad));
  for (const junk of [null, {}, { data: "x" }, { data: [null, 5, "a"] }]) assert.deepEqual(L.indexedPositions(junk, stocks), []);
  const a = { id: "42", ticker: "AAPL", lower: -19802, upper: 39604 }, b = { id: "43", ticker: "AAPL", lower: 0, upper: 19802 };
  assert.deepEqual(L.mergeSaved([a], [{ ...a, lower: 0 }, b]), [a, b], "the list's entry wins over the browser's for the same position");
  const srv = read("lib/server/starknet/stockLiquidity.ts");
  assert.match(srv, /positionStates\(owner, mergeSaved\(idx \?\? \[\], remembered\)\)/, "the list only names positions: every amount is re-read from the chain");
  assert.match(srv, /BigInt\(x\.positions_address \?\? "0x0"\) === BigInt\(EKUBO\.positions\)/);
});

test("gate: dark without its own flag; owner-only while the stocks are in owner preview; public only when the stocks are", () => {
  assert.equal(G.STOCKS_LP_ON, false, "no flag in this environment");
  for (const flag of [undefined, "", "0", "true", "2"]) assert.equal(G.stocksLpMode(flag, true, true), "off", JSON.stringify(flag));
  assert.equal(G.stocksLpMode("1", false, false), "off", "its flag alone opens nothing");
  assert.equal(G.stocksLpMode("1", false, true), "owner");
  assert.equal(G.stocksLpMode("1", true, false), "public");
  assert.equal(G.lpPageShown("off", ME, { ok: true }), false);
  assert.equal(G.lpPageShown("owner", ME, { ok: true }), true);
  for (const [addr, access] of [[null, { ok: true }], ["", { ok: true }], [ME, null], [ME, undefined], [ME, { ok: false }], [ME, { ok: "yes" }]]) assert.equal(G.lpPageShown("owner", addr, access), false);
  assert.equal(G.lpPageShown("public", null, null), true);
});

test("wiring: the page and the API sit behind the gate and the stocks' own access check; the server only reads", () => {
  const page = read("app/(site)/starknet/stocks/liquidity/page.tsx"), api = read("app/api/starknet/stock-liquidity/route.ts"), srv = read("lib/server/starknet/stockLiquidity.ts"), ui = read("components/starknet/stockLiquidity/LiquidityPage.tsx");
  assert.match(page, /STOCKS_LP_MODE === "off" \|\| !stocksBHost\(host\)/); assert.match(page, /notFound\(\)/); assert.match(page, /requestRegion/);
  assert.match(api, /!STOCKS_LP_ON \|\| !stockRouteBEnabled\(\) \|\| !stockRouteBConfig\(\)/); assert.match(api, /routeBAccess\(req\.headers, user\)/); assert.match(api, /status: 403/);
  assert.ok(api.indexOf("routeBAccess(") < api.indexOf("poolState("), "access is decided before any read");
  assert.ok(!/export async function POST/.test(api));
  for (const src of [srv, api]) assert.ok(!/execute|addInvokeTransaction|KEEPER_KEY|PRIVATE/i.test(src), "nothing on the server signs or sends");
  assert.match(ui, /lpPageShown\(mode, address, access\.data\)/);
  assert.match(ui, /depositProblem\(/);
  // the page always prints market price, pool price and the gap, and says how the pool follows the real price
  for (const id of ["sn-stock-lp-prices", "sn-stock-lp-status", "sn-stock-lp-tracking"]) assert.ok(ui.includes(`data-testid="${id}"`), id);
  assert.match(ui, /priceStatus\(pool, marketUsd\)/); assert.match(ui, /needsPriceReset\(pool, marketUsd\)/);
});

test("copy: the new files name no provider, bridge or other chain, and carry no long dashes", () => {
  for (const f of ["components/starknet/stockLiquidity/LiquidityPage.tsx", "components/starknet/stockLiquidity/gate.ts", "app/(site)/starknet/stocks/liquidity/page.tsx", "app/api/starknet/stock-liquidity/route.ts"]) {
    const src = read(f);
    // (code may say "robinhood" only as the feed's chain key, never in text a user reads)
    const shown = src.replace(/s\.chain === "robinhood"/g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    assert.ok(!/robinhood|layerswap|kyber|hyperlane|ekubo/i.test(shown.replace(/EKUBO\.\w+/g, "")), `${f} names a provider`);
    assert.ok(!/[–—]/.test(src), `${f} has a long dash`);
  }
});
