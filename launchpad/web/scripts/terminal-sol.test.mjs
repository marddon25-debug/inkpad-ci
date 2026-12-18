#!/usr/bin/env node
// lib/terminalSol.ts (Solana tape and asset from Jupiter's data API) and the Starknet on-chain
// value decoding in lib/terminalGt.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { isSolanaAddress, parseJupTrades, parseJupAsset, jupNextPage, SOL_DUST_USD } from "../lib/terminalSol.ts";
import { starknetUint } from "../lib/terminalGt.ts";

const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const SIG = "5yuPW9FXmJfdpJMmzyq2oQtZaDMDR6VcgKDgRuR9iKCdLL4yQGmzou1p1HRf361gyzP71Qp2QtXcAbCdEfGhJk";
const tx = (o) => ({ asset: JUP, type: "buy", usdVolume: 82.76, traderAddress: "8mJrW58MYrFUkWME7cBUTqgzda9ngxorCTbmw641GuB5", txHash: SIG, timestamp: "2026-10-10T16:19:43.000Z", usdPrice: 0.3683, amount: 224.72, nativeVolume: 0.75, actionId: "455318366000433000", ...o });

test("Solana addresses: base58, 32-44 chars, case kept", () => {
  assert.equal(isSolanaAddress(JUP), true);
  assert.equal(isSolanaAddress("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"), false);
  assert.equal(isSolanaAddress("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDv0N"), false); // 0 is not base58
  assert.equal(isSolanaAddress("short"), false);
});

test("Jupiter trades map field by field and come back oldest first", () => {
  const out = parseJupTrades({ txs: [tx({}), tx({ type: "sell", timestamp: "2026-10-10T16:19:00.000Z" })] }, JUP);
  assert.equal(out.length, 2);
  assert.equal(out[0].side, "sell");
  assert.deepEqual(out[1], { time: Date.parse("2026-10-10T16:19:43.000Z") / 1000, side: "buy", priceUsd: 0.3683, tokenAmount: 224.72, quoteAmount: 0.75, valueUsd: 82.76, trader: "8mJrW58MYrFUkWME7cBUTqgzda9ngxorCTbmw641GuB5", txHash: SIG });
});

test("dust, other mints, unknown types and bad ids are filtered or blanked", () => {
  const out = parseJupTrades({ txs: [
    tx({ usdVolume: SOL_DUST_USD / 2 }),
    tx({ asset: "So11111111111111111111111111111111111111112" }),
    tx({ asset: JUP.toLowerCase() }), // base58 is case-sensitive: not the same mint
    tx({ type: "transfer" }),
    tx({ amount: 0 }),
    tx({ traderAddress: "<script>", txHash: "nope" }),
  ] }, JUP);
  assert.equal(out.length, 1);
  assert.equal(out[0].trader, "");
  assert.equal(out[0].txHash, "");
  assert.equal(parseJupTrades({ error: "x" }, JUP), null);
});

test("the next-page cursor carries the last trade's time", () => {
  assert.equal(jupNextPage({ txs: [tx({})], next: "455318233000461000" }), "offset=455318233000461000&offsetTs=2026-10-10T16%3A19%3A43.000Z");
  assert.equal(jupNextPage({ txs: [], next: "1" }), null);
  assert.equal(jupNextPage({ txs: [tx({})] }), null);
});

test("the asset is the search hit whose id IS the mint, with safe links only", () => {
  const hit = { id: JUP, name: "Jupiter", symbol: "JUP", decimals: 6, icon: "https://static.jup.ag/jup/icon.png", holderCount: 838587, totalSupply: 6861486228.19, website: "javascript:alert(1)", twitter: "https://twitter.com/JupiterExchange" };
  const a = parseJupAsset([{ ...hit, id: "Other111111111111111111111111111111111111" }, hit], JUP);
  assert.equal(a.holderCount, 838587);
  assert.equal(a.decimals, 6);
  assert.equal(a.website, "");
  assert.equal(a.twitter, "https://twitter.com/JupiterExchange");
  assert.equal(parseJupAsset([{ ...hit, id: "Other111111111111111111111111111111111111" }], JUP), null);
  assert.equal(parseJupAsset({}, JUP), null);
});

test("Starknet call results: a felt, a u256 [low, high], and malformed answers", () => {
  assert.equal(starknetUint(["0x12"]), 18n);
  assert.equal(starknetUint(["0xcf3e22714860eb2b2fe0f91", "0x0"]), 0xcf3e22714860eb2b2fe0f91n);
  assert.equal(starknetUint(["0x1", "0x1"]), 1n + (1n << 128n));
  assert.equal(starknetUint(["0x" + "f".repeat(33), "0x1"]), null); // low limb over 128 bits
  for (const bad of [[], ["x"], ["0x1", "0x2", "0x3"], null, "0x1"]) assert.equal(starknetUint(bad), null);
});
