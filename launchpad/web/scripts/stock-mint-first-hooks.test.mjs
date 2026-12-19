// node --experimental-strip-types --test scripts/stock-mint-first-hooks.test.mjs
// STARKStock instant buy: the hooks route B's frozen files call (lib/server/starknet/stockMintFirstHooks.ts) are inert
// with the flag off (nothing else loads, no read, no throw), and the wiring in the frozen files stays behind them.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
delete process.env.STARKNET_STOCK_MINT_FIRST;
delete process.env.STOCK_MF_ROLE;
const H = await import("../lib/server/starknet/stockMintFirstHooks.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("flag off: every hook is a no-op that never throws", async () => {
  assert.equal(H.instantServerOn(), false);
  assert.equal(await H.instantQuote({ ticker: "NVDA", usdcIn6: 10_000_000n, feeBps: 50 }), undefined);
  const c = await H.instantConfirm({ ticker: "NVDA", usdcIn6: 10_000_000n, feeBps: 50 });
  assert.ok("refused" in c && /standard buy/i.test(c.refused));
  const o = { hash: "0x1", state: "delivered", box: "0x2", txs: {}, instant: { vault: "0x3", orderId: "0x4", firmPx6: "1", shares: "1", livePx6: "1", expiresAt: 0 } };
  await H.instantStep(o);
  assert.equal(o.instant.state, undefined);
  await H.instantKeeperTick(() => false);
  await H.instantWatch();
});

test("flag on but not the minter process: the step and the keeper tick still do nothing", async () => {
  process.env.STARKNET_STOCK_MINT_FIRST = "1";
  try {
    const o = { hash: "0x1", state: "delivered", box: "0x2", txs: {}, instant: { vault: "0x3", orderId: "0x4", firmPx6: "1", shares: "1", livePx6: "1", expiresAt: 0 } };
    await H.instantStep(o);
    assert.equal(o.instant.state, undefined);
    await H.instantKeeperTick(() => false);
  } finally { delete process.env.STARKNET_STOCK_MINT_FIRST; }
});

test("route B wiring: instant only on request, behind the server flag, USDC path only; buyer kept for the index", () => {
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /const instant = b\.instant === true && instantServerOn\(\) \?/);
  assert.match(sv, /if \(b\.instant === true && \(!instantServerOn\(\) \|\| pick\.path !== "usdc"\)\) throw bad\(/);
  assert.match(sv, /const ic = b\.instant === true \? await instantConfirm\(/);
  assert.match(sv, /refund_address: onChain, reference_id: hash/);
  assert.match(sv, /checkBuySwap\(d\.swap, \{ box, snUser: onChain, amount6: net6 \}\)/);
  assert.match(sv, /o = \{ hash, side: "buy", ticker: s\.ticker, snUser: sn,/); // the record stays the buyer's
  assert.match(sv, /if \(o\.instant\) throw bad\("This is an instant buy/); // no buyer rescue of the vault's box
  assert.match(sv, /"flushHome", \[chainUser\(o\), USDG\]/);
  assert.match(sv, /if \(o\.instant\) await instantStep\(o\);/);
  const w = src("lib/server/starknet/stockRouteBWorker.ts");
  assert.match(w, /if \(!kill && leader\) void instantKeeperTick\(/);
  assert.match(w, /void instantWatch\(\)\.catch\(\(\) => \{\}\);/);
});

test("page wiring: the standard buy stays the default; instant asked for only behind the page flag", () => {
  const tb = src("components/starknet/stocks/TradeBox.tsx");
  assert.match(tb, /useState<"instant" \| "standard">\("standard"\)/);
  assert.match(tb, /const useInstant = INSTANT_ON && side === "buy" && speed === "instant" && !!offer;/);
  assert.match(tb, /instant: INSTANT_ON && side === "buy" \}\)/);
  const v = src("lib/client/stocksVerify.ts");
  assert.match(v, /if \(!!p\.instant !== !!a\.instant\) fail\(/);
  assert.match(v, /pinnedInstantVault\(p\.ticker\)/);
});
