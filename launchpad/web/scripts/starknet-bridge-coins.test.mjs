// STARKPad bridge: many coins per chain, and the chained route (bridge to the chain's USDC, swap there).
// Pure helpers are imported; server files (server-only) are pinned by source.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const C = await import("../lib/starknet/bridgeCoins.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const tok = (symbol, extra = {}) => ({ symbol, decimals: 6, contract: `0x${symbol.length.toString(16).padStart(40, "0")}`, logo: "", priceUsd: 1, ...extra });

test("default list: native first, then the dollars and majors, then Layerswap's rank, capped", () => {
  const list = [tok("ZZZ", { rank: 1 }), tok("USDT"), tok("SOL"), tok("USDC"), tok("AAA", { rank: 5 }), tok("BBB", { rank: 2 })];
  const out = C.defaultCoins(list, "SOL").map((t) => t.symbol);
  assert.deepEqual(out, ["SOL", "USDC", "USDT", "ZZZ", "BBB", "AAA"]);
  assert.equal(C.defaultCoins(list, "SOL", 3).length, 3);
  assert.equal(C.defaultCoins([tok("USDC"), tok("usdc")], "").length, 1, "duplicate tickers collapse");
});

test("search: ticker prefix before contains; an address matches exactly, case-blind", () => {
  const list = [tok("WUSDC"), tok("USDC"), tok("USDT"), tok("JUP", { contract: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" })];
  assert.deepEqual(C.matchCoins(list, "usd").map((t) => t.symbol), ["USDC", "USDT", "WUSDC"]);
  assert.deepEqual(C.matchCoins(list, "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN").map((t) => t.symbol), ["JUP"]);
  assert.deepEqual(C.matchCoins(list, "   "), []);
  assert.deepEqual(C.matchCoins([tok("USD₮0"), tok("DAI")], "usdt").map((t) => t.symbol), ["USD₮0"], "the tether sign reads as T");
});

test("router addresses: native coins get the routers' own ids", () => {
  assert.equal(C.routerAddress({ contract: null }, "solana"), C.SOL_NATIVE);
  assert.equal(C.routerAddress({ contract: null }, "evm"), C.EVM_NATIVE);
  assert.equal(C.routerAddress({ contract: "0xabc" }, "evm"), "0xabc");
});

test("decimals: exact both ways, rounding down", () => {
  assert.equal(C.rawToDecimal(1_026_630n, 6), "1.02663");
  assert.equal(C.rawToDecimal(5n, 9), "0.000000005");
  assert.equal(C.decimalToRaw("1.0266309", 6), 1_026_630n);
  assert.equal(C.decimalToRaw(24.75, 6), 24_750_000n);
  assert.equal(C.decimalToRaw("1e5", 6), 0n, "junk is zero, never a guess");
});

test("the destination swap sells what arrived from this transfer, never more than planned", () => {
  assert.equal(C.swapInput(100n, 50n, 140n), 90n, "only the delta");
  assert.equal(C.swapInput(100n, 50n, 500n), 100n, "never more than the plan");
  assert.equal(C.swapInput(100n, null, 80n), 80n);
  assert.equal(C.swapInput(100n, 50n, 40n), 0n);
  assert.equal(C.swapInput(100n, 0n, null), 0n, "unreadable balance: nothing");
});

test("second-signature note says 2 signatures, the gas, and where the USDC stays", () => {
  const n = C.secondSignNote("Solana", "SOL", true);
  assert.match(n, /^2 signatures/);
  assert.match(n, /brings a little SOL/);
  assert.match(n, /USDC stays in your Solana wallet/);
  assert.match(C.secondSignNote("Base", "ETH", false), /needs a little ETH there for gas/);
  assert.doesNotMatch(n, /\p{Extended_Pictographic}/u, "no emojis");
});

test("server: Layerswap swap listings (include_swaps) feed the out lists and the in pairs, cached with last-good", () => {
  const b = src("lib/server/starknet/bridge.ts");
  assert.match(b, /include_swaps=true/);
  assert.match(b, /export async function swapListings/);
  // last good kept on a failed refresh (marked degraded: asked again within a minute; lib/starknet/lsBudget.ts)
  assert.match(b, /if \(hit\) return markDegraded\(hit\.v\);/);
  assert.match(b, /swapSwr\.get\(`\$\{direction\}:\$\{starknetToken\}`/);
  assert.match(b, /swapListings\("in", "USDC"\)/);
});

test("server: the out list is per chain defaults + search, and a listed coin quotes through Starknet USDC", () => {
  const o = src("lib/server/starknet/bridgeOut.ts");
  assert.match(o, /defaultsFor\(all, native\)/);
  assert.match(o, /searchable/);
  assert.match(o, /swapListings\("out", "USDC"\)[\s\S]{0,500}pairs\.push\(\{ network, src: usdc, dest: listed \}\)/);
  assert.match(o, /if \(!pairs\.some\(\(p\) => p\.src\.symbol === "USDC"\)\)/, "the one-signature swap listing is a candidate next to the plain pairs");
  const c = src("lib/server/starknet/bridgeCoins.ts");
  assert.match(c, /relayTokens\(/);
  assert.match(c, /lite-api\.jup\.ag\/tokens\/v2\/search/);
  assert.match(c, /chained: true/);
  assert.match(src("app/api/starknet/bridge/route.ts"), /outTokens/);
});

test("server: chained route = best routes to the chain's USDC, then the chain's router, quoted on leg 1's minimum", () => {
  const o = src("lib/server/starknet/bridgeOut.ts");
  assert.match(o, /async function chainedRoutes/);
  assert.match(o, /planOut\(\{ \.\.\.r, destToken: "USDC" \}, \{ refuel, noChain: true \}\)/, "no recursion past one level; gas brought along");
  assert.match(o, /decimalToRaw\(f\.minReceive \?\? f\.receive/);
  assert.match(o, /srcQuote\(\{ fromChain: chainId, toChain: chainId/);
  assert.match(o, /signatures: 2, note: secondSignNote/);
  assert.match(o, /const chainedP = chainable/, "quoted alongside every direct provider, then ranked on net received");
  assert.match(o, /via0\.startsWith\("chain:"\)/);
  assert.match(o, /createOutLeg\(\{ \.\.\.r, destToken: "USDC", via: via0\.slice\(6\) \}/);
});

test("client: the second leg sells at most what arrived, says where the USDC is, and done waits for the swap", () => {
  const s = src("components/starknet/BridgeSecondLeg.tsx");
  assert.match(s, /swapInput\(planned, null/);
  assert.match(s, /stays at \$\{short\(destAddress\)\} on \$\{second\.chain\}/);
  assert.match(s, /Connect the wallet that received it/);
  assert.match(s, /srcStatus=/);
  assert.match(s, /preflight\(/);
  const v = src("components/starknet/BridgeOut.tsx");
  assert.match(v, /job\.status === "completed" && \(!sec \|\| swapped\)/);
  assert.match(v, /data-second-sign/);
  assert.match(v, /outTokens=/);
  const e = src("components/starknet/bridgeOutEngine.ts");
  assert.match(e, /if \(!job\.second\) onDone\?\.\(\)/);
});

test("terminal buy: any coin a source chain's routers know becomes a Pay-with source (x:CHAIN:ADDRESS)", async () => {
  const W = await import("../lib/starknet/payWith.ts");
  const jup = W.searchedSource("SOLANA_MAINNET", { address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP", decimals: 6, logo: "" });
  assert.equal(jup.key, "x:SOLANA_MAINNET:JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
  assert.equal(jup.wallet, "solana");
  assert.equal(W.paySource(jup.key), jup, "SwapBox resolves the pick");
  const usdc = W.searchedSource("BASE_MAINNET", { address: "0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913", symbol: "USDC", decimals: 6 });
  assert.equal(usdc.key, "x:BASE_MAINNET:USDC", "a catalog coin keeps its measured entry");
  assert.equal(W.searchedSource("NOPE_MAINNET", { address: "0x1", symbol: "X", decimals: 6 }), undefined);
  assert.equal(W.searchedSource("BASE_MAINNET", { address: "", symbol: "X", decimals: 6 }), undefined);
  const p = src("components/starknet/PayPicker.tsx");
  assert.match(p, /route\?tokens=\$\{c\.key\}&q=/);
  assert.match(p, /searchedSource\(c\.key, x\)/);
});

test("terminal sell: 6 quick chips, any other coin through the searchable picker, the 2-signature note, the minimum", () => {
  const s = src("components/starknet/SwapBox.tsx");
  assert.match(s, /const chips = \(net\?\.tokens \?\? \[\]\)\.slice\(0, 6\);/);
  assert.match(s, /bridge\?outTokens=\$\{encodeURIComponent\(net\.name\)\}/);
  assert.match(s, /setDestExtra\(\{ net: net\.name, tok: t \}\); setDestSym\(t\.address\);/);
  assert.match(s, /route\?\.signatures === 2 && route\.note/);
  assert.match(s, /route\.minReceive \?\? route\.receive/);
});
