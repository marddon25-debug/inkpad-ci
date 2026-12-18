// The trade box's instant path (lib/starknet/stockPoolFill.ts): the router quote it asks for and how the answer is read,
// the choice (pool only when at least as good as the normal route, never without one), and the exact calls signed.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/starknet/stockPoolFill.ts");
const { EKUBO, USDC, MIN_SQRT_RATIO, MAX_SQRT_RATIO } = await import("../lib/starknet/constants.ts");
const { keyFelts, stockPoolKey } = await import("../lib/starknet/stockLiquidity.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const HI = JSON.parse(read("lib/starknet/stockRouteB.json")).stocks.AAPL.sToken, LO = "0x0abc", ME = "0x0123456789abcdef";
const M = (1n << 128n) - 1n, hex = (v) => "0x" + BigInt(v).toString(16), same = (a, b) => assert.equal(BigInt(a), BigInt(b));
const E18 = 10n ** 18n;

test("quote: the 0.3% pool, the input token, and the price limit on the side the trade moves, both token orders", () => {
  for (const s of [HI, LO]) for (const side of ["buy", "sell"]) {
    const d = F.quoteFelts(s, side, 5_000_000n), key = stockPoolKey(s), inTok = side === "buy" ? USDC.address : s;
    assert.equal(d.length, 11);
    assert.deepEqual(d.slice(0, 5), keyFelts(key));
    const limit = BigInt(inTok) === BigInt(key.token0) ? MIN_SQRT_RATIO : MAX_SQRT_RATIO;
    same(d[5], limit & M); same(d[6], limit >> 128n); same(d[7], 0); same(d[8], inTok); same(d[9], 5_000_000n); same(d[10], 0);
  }
  for (const bad of [0n, -1n, 1n << 128n]) assert.throws(() => F.quoteFelts(HI, "buy", bad));
});

test("answer: paid in positive, paid out negative; a part fill, a wrong sign or a malformed answer is null", () => {
  // the live router's answer for 1 STRK sold as token1 on 2026-12-16: ["0x9a9b","0x1","0xde0b6b3a7640000","0x0"]. S-AAPL sorts the same way.
  assert.equal(F.filledOut(["0x9a9b", "0x1", "0xde0b6b3a7640000", "0x0"], HI, "sell", E18), 39579n);
  assert.equal(F.filledOut([hex(100_000_000n), "0x0", hex(E18 / 2n), "0x1"], HI, "buy", 100_000_000n), E18 / 2n);
  assert.equal(F.filledOut([hex(E18 / 2n), "0x1", hex(100_000_000n), "0x0"], LO, "buy", 100_000_000n), E18 / 2n);
  assert.equal(F.filledOut([hex(60_000_000n), "0x0", hex(E18 / 3n), "0x1"], HI, "buy", 100_000_000n), null, "too thin for the whole amount");
  for (const bad of [null, [], ["0x1"], ["0x1", "0x2", "0x1", "0x1"], ["x", "0x0", "0x1", "0x1"], [hex(100_000_000n), "0x0", hex(E18), "0x0"], [hex(100_000_000n), "0x0", "0x0", "0x0"]])
    assert.equal(F.filledOut(bad, HI, "buy", 100_000_000n), null, JSON.stringify(bad));
});

test("choice: the pool only when it gives at least the normal route's expected amount; no normal quote = never the pool", () => {
  const base = { side: "buy", amountIn: 100_000_000n, poolOut: 1_000_000n, routeExpect: 1_000_000n, slippageBps: 50 };
  assert.deepEqual(F.pickPoolFill(base), { side: "buy", amountIn: 100_000_000n, out: 1_000_000n, min: 995_000n });
  assert.equal(F.pickPoolFill({ ...base, poolOut: 999_999n }), null, "one unit worse = the normal route");
  for (const o of [{ routeExpect: null }, { routeExpect: 0n }, { poolOut: null }, { poolOut: 0n }, { amountIn: null }, { slippageBps: 0 }, { slippageBps: 5_000 }, { slippageBps: 0.5 }]) assert.equal(F.pickPoolFill({ ...base, ...o }), null, Object.keys(o)[0]);
  assert.equal(F.pickPoolFill({ ...base, poolOut: 1n, routeExpect: 1n }), null, "a minimum that rounds to zero is never offered");
});

test("calls: pay the pool, swap, the minimum to the trader, the rest back; nothing approved", () => {
  for (const s of [HI, LO]) for (const side of ["buy", "sell"]) {
    const f = { side, amountIn: 7_000_000n, out: 1_000n, min: 995n }, c = F.poolFillCalls(s, f, ME);
    const inTok = side === "buy" ? USDC.address : s, outTok = side === "buy" ? s : USDC.address;
    assert.deepEqual(c.map((x) => x.entry_point), ["transfer", "swap", "clear_minimum_to_recipient", "clear"]);
    same(c[0].contract_address, inTok); same(c[0].calldata[0], EKUBO.router); same(c[0].calldata[1], 7_000_000n);
    for (const x of c.slice(1)) same(x.contract_address, EKUBO.router);
    assert.deepEqual(c[1].calldata.map(BigInt), F.quoteFelts(s, side, 7_000_000n).map(BigInt), "signs exactly the swap that was quoted");
    same(c[2].calldata[0], outTok); same(c[2].calldata[1], 995n); same(c[2].calldata[3], ME);
    same(c[3].calldata[0], inTok);
  }
  assert.throws(() => F.poolFillCalls(HI, { side: "buy", amountIn: 1n, out: 1n, min: 0n }, ME));
  assert.throws(() => F.poolFillCalls(HI, { side: "buy", amountIn: 1n, out: 1n, min: 1n }, "0x0"));
});

test("wiring: dark without the liquidity flag; access first; a result only after the receipt; no provider named", () => {
  const hook = read("components/starknet/stockLiquidity/usePoolFill.tsx"), api = read("app/api/starknet/stock-liquidity/route.ts"), wait = read("lib/client/starknetTx.ts");
  assert.match(hook, /const on = STOCKS_LP_ON && a\.enabled/);
  assert.ok(api.indexOf("routeBAccess(") < api.indexOf("poolQuote(quote"), "access is decided before any read");
  assert.match(wait, /state: "succeeded" \| "reverted" \| "timeout"/); assert.match(hook, /r\.state === "succeeded"/);
  assert.ok(hook.indexOf("is in your wallet") > hook.indexOf('r.state === "succeeded"'));
  const shown = hook.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/robinhood|layerswap|kyber|hyperlane|ekubo|bridge/i.test(shown)); assert.ok(!/[–—]/.test(hook));
});
