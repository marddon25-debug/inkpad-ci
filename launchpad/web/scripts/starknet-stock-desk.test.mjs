// UniStockDesk JS side (lib/starknet/stockDesk.ts) + the reserve keeper's plan (lib/server/starknet/stockReserve.ts).
// The digest vector and the fill numbers are the ones cairo/stock_desk/tests/test_desk.cairo pins, so the two stay equal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { recoverAddress } from "viem";
import { privateKeyToAccount, sign } from "viem/accounts";
import { SN_MAIN, buildQuote, buyCalls, buyMath, deskCapacity, inBand, loosens, priceDigest, priceOk, sellCalls, sellMath, sideText, toPriceE18, trail, withSlippage } from "../lib/starknet/stockDesk.ts";
import { DEFAULT_TARGETS, LEAN_TARGETS, planReserve, scaledTargets, seedCost } from "../lib/server/starknet/stockReserve.ts";

const E18 = 10n ** 18n;
const USDC = 1_000_000n;
const P0 = 250n * E18;
const KEY = "0x" + "11".repeat(32);

test("the digest is the one the Cairo contract computes (test_digest_matches_viem)", async () => {
  const d = priceDigest({ chainId: SN_MAIN, desk: "0x0123456789abcdef", token: "0xabc", price: P0, issuedAt: 1700000000, expiry: 1700000030 });
  assert.equal(d, "0xfb969fa64ee1943111f9fe0219ea585e7e065adc6d2cb97463729933b583ebd7");
  const s = await sign({ hash: d, privateKey: KEY });
  assert.equal(s.r, "0xf429370076dd515372275b76402be23c929cedf5319bad3b56cddab6018e5b17");
  assert.equal(await recoverAddress({ hash: d, signature: s }), privateKeyToAccount(KEY).address);
  // bound to chain, desk, token, price and window
  for (const x of [{ chainId: 1n }, { desk: "0x1" }, { token: "0xabd" }, { price: P0 + 1n }, { expiry: 1700000031 }]) {
    assert.notEqual(priceDigest({ chainId: SN_MAIN, desk: "0x0123456789abcdef", token: "0xabc", price: P0, issuedAt: 1700000000, expiry: 1700000030, ...x }), d);
  }
});

test("fill math = the contract's (rounding favours the reserve)", () => {
  const b = buyMath(1_000n * USDC, P0, 18, 50);
  assert.equal(b.fee, 5n * USDC);
  assert.equal(b.out, (398n * E18) / 100n);
  const s = sellMath(2n * E18, P0, 18, 50);
  assert.equal(s.out + s.fee, 500n * USDC);
  assert.equal(buyMath(199n, P0, 18, 50).fee, 1n);
  assert.equal(buyMath(1n, 370_000_000_000_000_000n, 6, 50).out, 0n);
  // a round trip never profits
  const got = buyMath(1_999n * USDC, P0, 18, 50).out;
  assert.ok(sellMath(got, P0, 18, 50).out < 1_999n * USDC);
});

test("anchor trail + band = the contract's", () => {
  const room = (P0 * 3000n * 3600n) / 10_000n / 86_400n;
  assert.equal(trail(P0, P0 * 2n, 3600, 3000), P0 + room);
  assert.equal(trail(P0, (P0 * 101n) / 100n, 86_400 * 3, 3000), (P0 * 101n) / 100n);
  assert.equal(trail(P0, P0 / 2n, 86_400 * 3, 3000), (P0 * 70n) / 100n, "capped at one day of drift");
  assert.equal(inBand(P0, (P0 * 1049n) / 1000n, 500), true);
  assert.equal(inBand(P0, (P0 * 106n) / 100n, 500), false);
  const st = { anchor: P0, anchorAt: 1000, bandBps: 500, maxDriftBpsDay: 3000 };
  assert.equal(priceOk(st, { price: P0, issuedAt: 1000, expiry: 1121 }, 1000).why, "BadPrice: ttl");
  assert.equal(priceOk(st, { price: P0, issuedAt: 1001, expiry: 1030 }, 1000).why, "BadPrice: expired");
  assert.equal(priceOk(st, { price: P0 * 2n, issuedAt: 1000, expiry: 1030 }, 1000).why, "BadPrice: band");
  assert.equal(priceOk(st, { price: P0, issuedAt: 1000, expiry: 1030 }, 1000).ok, true);
});

test("calls: one multicall each, u256 split low/high, signed price in contract order", () => {
  const p = { price: P0, issuedAt: 10, expiry: 35, v: 28, r: (1n << 200n) + 5n, s: 7n };
  const [ap, buy] = buyCalls("0xdesk", "0xusdc", "0xtok", 1_000n * USDC, 3n * E18, p);
  assert.deepEqual(ap, { contractAddress: "0xusdc", entrypoint: "approve", calldata: ["0xdesk", "0x3b9aca00", "0x0"] });
  assert.equal(buy.entrypoint, "buy");
  assert.equal(buy.calldata.length, 1 + 2 + 2 + 2 + 3 + 2 + 2);
  assert.deepEqual(buy.calldata.slice(5, 7), [`0x${P0.toString(16)}`, "0x0"]); // 250e18 low, high
  assert.deepEqual(buy.calldata.slice(10, 12), ["0x5", `0x${(1n << 72n).toString(16)}`]); // r = 2^200 + 5 -> low 5, high 2^72
  const [ap2, sell] = sellCalls("0xdesk", "0xtok", E18, 1n, p);
  assert.equal(ap2.contractAddress, "0xtok");
  assert.equal(sell.entrypoint, "sell");
  assert.equal(withSlippage(10_000n, 30), 9_970n);
});

const onchain = (over = {}) => ({
  decimals: 18, spreadBps: 50, bandBps: 500, maxDriftBpsDay: 3000, anchor: P0, anchorAt: 1_000, listed: true, halted: false, paused: false,
  roomBuy: 2_000n * USDC, roomSell: 2_000n * USDC, stockHeld: 100n * E18, usdcHeld: 20_000n * USDC, ...over,
});
const signer = async (hash) => { const s = await sign({ hash, privateKey: KEY }); return { r: BigInt(s.r), s: BigInt(s.s), v: Number(s.v) }; };
const q = (over = {}) => buildQuote({ desk: "0x0123", chainId: SN_MAIN, token: "0xabc", side: "buy", amount: 1_000n * USDC, now: 1_000, priceUsd: 250, priceAt: 990, onchain: onchain(), sign: signer, ...over });

test("quote: signs a price the contract accepts, recovers to the signer", async () => {
  const r = await q();
  assert.equal(r.ok, true);
  assert.equal(r.out, ((398n * E18) / 100n).toString());
  assert.equal(r.signed.price, P0.toString());
  assert.ok(r.signed.expiry - r.signed.issuedAt <= 120);
  const d = priceDigest({ chainId: SN_MAIN, desk: "0x0123", token: "0xabc", price: P0, issuedAt: r.signed.issuedAt, expiry: r.signed.expiry });
  const sig = { r: "0x" + BigInt(r.signed.r).toString(16).padStart(64, "0"), s: "0x" + BigInt(r.signed.s).toString(16).padStart(64, "0"), v: BigInt(r.signed.v) };
  assert.equal(await recoverAddress({ hash: d, signature: sig }), privateKeyToAccount(KEY).address);
  assert.equal(BigInt(r.minOut), withSlippage(BigInt(r.out), 30));
  const s = await q({ side: "sell", amount: 2n * E18 });
  assert.equal(BigInt(s.out) + BigInt(s.fee), 500n * USDC);
});

test("quote: refuses what the contract would refuse (and says why)", async () => {
  assert.match((await q({ priceUsd: null })).why, /not confirmed/);
  assert.match((await q({ priceAt: 900 })).why, /updating/);
  assert.match((await q({ priceUsd: 300 })).why, /safety band/);
  assert.match((await q({ amount: 2_001n * USDC })).why, /limit/);
  assert.match((await q({ onchain: onchain({ stockHeld: E18 }) })).why, /can fill up to/);
  assert.match((await q({ side: "sell", amount: 2n * E18, onchain: onchain({ usdcHeld: 100n * USDC }) })).why, /can fill up to 100\.00 USDC/);
  assert.match((await q({ onchain: onchain({ paused: true }) })).why, /paused/);
  assert.match((await q({ onchain: onchain({ halted: true }) })).why, /halted/);
  assert.match((await q({ onchain: onchain({ listed: false }) })).why, /not available yet/);
  assert.match((await q({ amount: 0n })).why, /amount/);
  assert.match((await q({ amount: 1n, onchain: onchain({ decimals: 0 }) })).why, /too small/);
});

test("toPriceE18 keeps 9 decimals and drops float noise", () => {
  assert.equal(toPriceE18(250), P0);
  assert.equal(toPriceE18(0.1 + 0.2), 300_000_000n * 10n ** 9n);
  assert.equal(toPriceE18(-1), 0n);
  assert.equal(toPriceE18(Number.NaN), 0n);
});

test("limits: any increase is a loosen (waits two days)", () => {
  const cur = { buyCap: 10n, buyPerSec: 1n, sellCap: 10n, sellPerSec: 1n, maxTx: 5n };
  assert.equal(loosens(cur, { ...cur, maxTx: 6n }), true);
  assert.equal(loosens(cur, { ...cur, buyCap: 9n, sellPerSec: 2n }), true);
  assert.equal(loosens(cur, { ...cur, buyCap: 1n, maxTx: 1n }), false);
});

const stock = (ticker, held, price, over = {}) => ({ ticker, token: "0x" + ticker, arcToken: "0xa" + ticker, decimals: 18, held, priceUsd: price, ...over });

test("reserve plan: restock low stocks, return excess, sweep or fund USDC", () => {
  const plan = planReserve({ stocks: [stock("TSLA", E18, 250), stock("NVDA", 20n * E18, 180), stock("AAPL", 2n * E18, 230)], usdcHeld: 3_000n * USDC });
  const t = plan.find((x) => x.ticker === "TSLA");
  assert.deepEqual(t, { kind: "restock", ticker: "TSLA", token: "0xTSLA", arcToken: "0xaTSLA", usd: 750 });
  const n = plan.find((x) => x.ticker === "NVDA");
  assert.equal(n.kind, "return-stock");
  assert.equal(n.usd, 2_600);
  assert.ok(!plan.some((x) => x.ticker === "AAPL"), "460 USD is between the marks");
  // USDC
  assert.deepEqual(planReserve({ stocks: [], usdcHeld: 9_000n * USDC }), [{ kind: "sweep-usdc", amount: (6_000n * USDC).toString(), usd: 6_000 }]);
  assert.deepEqual(planReserve({ stocks: [], usdcHeld: 500n * USDC }), [{ kind: "fund-usdc", usd: 2_500 }]);
  // restocks that would drain the float ask for funding
  const p2 = planReserve({ stocks: [stock("TSLA", 0n, 250), stock("MSTR", 0n, 300)], usdcHeld: 2_500n * USDC });
  assert.ok(p2.some((x) => x.kind === "fund-usdc"));
});

test("reserve plan: moves nothing when paused, skips unpriced or halted, never dust", () => {
  assert.deepEqual(planReserve({ stocks: [stock("TSLA", 0n, 250)], usdcHeld: 0n, paused: true }), []);
  assert.deepEqual(planReserve({ stocks: [stock("TSLA", 0n, null)], usdcHeld: 3_000n * USDC }), [{ kind: "skip", ticker: "TSLA", why: "no confirmed price" }]);
  assert.deepEqual(planReserve({ stocks: [stock("TSLA", 0n, 250, { halted: true })], usdcHeld: 3_000n * USDC }), [{ kind: "skip", ticker: "TSLA", why: "halted" }]);
  assert.deepEqual(planReserve({ stocks: [stock("TSLA", 0n, 250)], usdcHeld: 3_000n * USDC }, { ...DEFAULT_TARGETS, stockTargetUsd: 340, minMoveUsd: 50 }), [{ kind: "restock", ticker: "TSLA", token: "0xTSLA", arcToken: "0xaTSLA", usd: 340 }]);
  assert.deepEqual(planReserve({ stocks: [stock("TSLA", E18, 250)], usdcHeld: 3_000n * USDC }, { ...DEFAULT_TARGETS, stockTargetUsd: 290 }), []);
});

test("seed cost: inventory per stock + the USDC float", () => {
  assert.deepEqual(seedCost(10), { stocks: 10, inventoryUsd: 10_000, usdcFloat: 3_000, arcBuyFeeUsd: 0, totalUsdc: 13_000 });
  assert.equal(seedCost(10, DEFAULT_TARGETS, 50).arcBuyFeeUsd, 50);
});

test("gradual funding: caps follow what the desk holds, and an empty side is 'not available yet', not an error", async () => {
  // a lean desk: 0.2 TSLA ($50) and $30 of USDC, with rate limits far above that
  const lean = onchain({ stockHeld: E18 / 5n, usdcHeld: 30n * USDC, roomBuy: 10_000n * USDC, roomSell: 10_000n * USDC });
  const cap = deskCapacity(lean, P0);
  assert.equal(cap.buyBy, "inventory");
  assert.equal(cap.sellBy, "inventory");
  assert.equal(cap.maxSellUsdc, 30n * USDC);
  // the largest buy it offers is fillable on chain (out <= held), and one more USDC is not
  assert.ok(buyMath(cap.maxBuyUsdc, P0, 18, 50).out <= lean.stockHeld);
  assert.ok(buyMath(cap.maxBuyUsdc + USDC, P0, 18, 50).out > lean.stockHeld);
  assert.ok(sellMath(cap.maxSellRaw, P0, 18, 50).out + sellMath(cap.maxSellRaw, P0, 18, 50).fee <= 30n * USDC);
  const ok = await q({ amount: cap.maxBuyUsdc, onchain: lean });
  assert.equal(ok.ok, true);
  assert.equal(ok.maxIn, cap.maxBuyUsdc.toString());
  assert.equal(ok.spreadBps, 50);
  const tooBig = await q({ amount: cap.maxBuyUsdc + USDC, onchain: lean });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.maxIn, cap.maxBuyUsdc.toString());
  // the rate limit binds when it is the smaller one
  assert.equal(deskCapacity(onchain({ roomBuy: 10n * USDC }), P0).buyBy, "limit");
  // no inventory: each side on its own
  const noStock = onchain({ stockHeld: 0n });
  assert.equal(deskCapacity(noStock, P0).buy, "no-inventory");
  assert.equal(deskCapacity(noStock, P0).sell, "open");
  assert.match((await q({ onchain: noStock, ticker: "TSLA" })).why, /TSLA is not available yet/);
  assert.equal((await q({ side: "sell", amount: E18, onchain: noStock })).ok, true, "selling still works with USDC on the desk");
  assert.match((await q({ side: "sell", amount: E18, onchain: onchain({ usdcHeld: 0n }) })).why, /not available yet/);
  assert.equal(deskCapacity(onchain({ listed: false }), P0).buy, "not-listed");
  assert.match(sideText("not-listed", "buy", "NVDA"), /NVDA is not available yet/);
  // no confirmed price: nothing fillable, no throw
  assert.equal(deskCapacity(onchain(), 0n).maxBuyUsdc, 0n);
  assert.equal(deskCapacity(onchain(), 0n).maxSellRaw, 0n);
});

test("reserve targets scale with the desk (lean start)", () => {
  assert.deepEqual(DEFAULT_TARGETS, { stockLowUsd: 300, stockTargetUsd: 1_000, stockHighUsd: 3_000, usdcLow: 1_000, usdcTarget: 3_000, usdcHigh: 8_000, minMoveUsd: 50 });
  assert.equal(LEAN_TARGETS.stockTargetUsd, 50);
  assert.equal(LEAN_TARGETS.minMoveUsd, 5);
  // a lean desk with $10 of TSLA asks to restock $40 (to the $50 target), never the $1,000 plan
  const p = planReserve({ stocks: [stock("TSLA", (E18 * 4n) / 100n, 250)], usdcHeld: 100n * USDC }, LEAN_TARGETS);
  assert.deepEqual(p, [{ kind: "restock", ticker: "TSLA", token: "0xTSLA", arcToken: "0xaTSLA", usd: 40 }]);
  assert.equal(seedCost(2, LEAN_TARGETS).totalUsdc, 150);
  assert.equal(scaledTargets(200, 100).minMoveUsd, 10);
});
