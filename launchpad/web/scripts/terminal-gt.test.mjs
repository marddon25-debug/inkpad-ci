#!/usr/bin/env node
// lib/terminalGt.ts: the terminal's GeckoTerminal fallback (trades tape + holders), which carries
// the tape on chains whose keyless RPCs refuse log scans (Base, BSC: measured 2026-10-10).
import assert from "node:assert/strict";
import test from "node:test";
import { parseGtTrades, parseGtHolders, feltHex, isStarknetAddress } from "../lib/terminalGt.ts";

const TOKEN = "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82";
const USDT = "0x55d398326f99059ff775485246999027b3197955";
const row = (o) => ({ attributes: { block_timestamp: "2026-10-10T15:21:00Z", tx_hash: "0x" + "ab".repeat(32), tx_from_address: "0xb578314a1cd4e81284405638a6bed9597b43f9e1", volume_in_usd: "530.5", ...o } });

test("a sell of the token: amounts, price and side come from the token's leg", () => {
  const [t] = parseGtTrades([row({ from_token_address: TOKEN.toLowerCase(), to_token_address: USDT, from_token_amount: "242.5", to_token_amount: "530.7", price_from_in_usd: "2.187", price_to_in_usd: "0.997" })], TOKEN);
  assert.deepEqual(t, { time: Date.parse("2026-10-10T15:21:00Z") / 1000, side: "sell", priceUsd: 2.187, tokenAmount: 242.5, quoteAmount: 530.7, valueUsd: 530.5, trader: "0xb578314a1cd4e81284405638a6bed9597b43f9e1", txHash: "0x" + "ab".repeat(32) });
});

test("a buy uses the 'to' leg, and the side ignores GeckoTerminal's base-relative kind", () => {
  const [t] = parseGtTrades([row({ kind: "sell", from_token_address: USDT, to_token_address: TOKEN, from_token_amount: "100", to_token_amount: "45", price_from_in_usd: "1", price_to_in_usd: "2.2" })], TOKEN);
  assert.equal(t.side, "buy");
  assert.equal(t.tokenAmount, 45);
  assert.equal(t.quoteAmount, 100);
  assert.equal(t.priceUsd, 2.2);
});

test("rows of other tokens, zero amounts, bad times and bad ids are dropped or blanked; output ascends", () => {
  const rows = [
    row({ block_timestamp: "2026-10-10T15:22:00Z", from_token_address: USDT, to_token_address: TOKEN, from_token_amount: "1", to_token_amount: "1" }),
    row({ from_token_address: USDT, to_token_address: "0x" + "11".repeat(20), from_token_amount: "1", to_token_amount: "1" }),
    row({ from_token_address: TOKEN, to_token_address: USDT, from_token_amount: "0", to_token_amount: "1" }),
    row({ block_timestamp: "not a date", from_token_address: TOKEN, to_token_address: USDT, from_token_amount: "1", to_token_amount: "1" }),
    row({ block_timestamp: "2026-10-10T15:20:00Z", tx_hash: "javascript:alert(1)", tx_from_address: "nope", from_token_address: TOKEN, to_token_address: USDT, from_token_amount: "1", to_token_amount: "1" }),
  ];
  const out = parseGtTrades(rows, TOKEN);
  assert.equal(out.length, 2);
  assert.ok(out[0].time < out[1].time);
  assert.equal(out[0].txHash, "");
  assert.equal(out[0].trader, "");
});

test("unreadable responses are null (unread), not an empty tape", () => {
  assert.equal(parseGtTrades(undefined, TOKEN), null);
  assert.equal(parseGtTrades({ errors: [] }, TOKEN), null);
  assert.deepEqual(parseGtTrades([], TOKEN), []);
});

test("holders: count and top-10 share, null when absent or zero", () => {
  assert.deepEqual(parseGtHolders({ data: { attributes: { holders: { count: 1192224, distribution_percentage: { top_10: "60.2689" }, last_updated: "2026-10-10T13:31:44Z" } } } }), { count: 1192224, top10Pct: 60.2689, asOf: Date.parse("2026-10-10T13:31:44Z") / 1000 });
  assert.equal(parseGtHolders({ data: { attributes: { holders: { count: 3 } } } }).asOf, 0); // undated
  assert.equal(parseGtHolders({ data: { attributes: { holders: null } } }), null);
  assert.equal(parseGtHolders({ data: { attributes: { holders: { count: 0 } } } }), null);
  assert.equal(parseGtHolders({ status: { error_code: 429 } }), null);
  assert.equal(parseGtHolders({ data: { attributes: { holders: { count: 5, distribution_percentage: { top_10: "140" } } } } }).top10Pct, 100);
});

// ── Starknet (felts) ───────────────────────────────────────────────────────────────────────────

const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const SUSDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";

test("felts normalise to 64 hex digits; non-felts are rejected", () => {
  assert.equal(feltHex("0x4718F5A0FC34CC1AF16A1CDEE98FFB20C31F5CD61D6AB07201858F4287C938D"), STRK);
  assert.equal(feltHex("0x1"), "0x" + "0".repeat(63) + "1");
  for (const bad of ["", "0x", "4718f5", "0x" + "1".repeat(65), "0xzz", null]) assert.equal(feltHex(bad), "");
});

test("Starknet addresses are told apart from EVM ones by length", () => {
  assert.equal(isStarknetAddress(STRK), true);
  assert.equal(isStarknetAddress("0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82"), false);
  assert.equal(isStarknetAddress("0x" + "a".repeat(41)), true);
});

test("Starknet trades match across zero-padding and keep 64-digit trader and tx ids", () => {
  const rows = [row({
    tx_hash: "0x31003213b7a0c6278aa3a7c61deda93b0f4ea53c6ad900fa85d77a4a669f560",
    tx_from_address: "0x68b840b0ffc7f79b3b4c56ac59b547ccd95da4ca1c7d3094e1e506c7d4a3b8b",
    from_token_address: STRK, to_token_address: SUSDC, from_token_amount: "100", to_token_amount: "9.3",
    price_from_in_usd: "0.093", price_to_in_usd: "1",
  })];
  const [t] = parseGtTrades(rows, "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", { felt: true });
  assert.equal(t.side, "sell");
  assert.equal(t.trader, "0x068b840b0ffc7f79b3b4c56ac59b547ccd95da4ca1c7d3094e1e506c7d4a3b8b");
  assert.equal(t.txHash, "0x031003213b7a0c6278aa3a7c61deda93b0f4ea53c6ad900fa85d77a4a669f560");
  // The EVM path would have blanked both (they are not 20-byte addresses / 32-byte hashes).
  assert.equal(parseGtTrades(rows, STRK)[0].trader, "");
  assert.equal(parseGtTrades(rows, "not a felt", { felt: true }), null);
});

test("a swap GeckoTerminal lists twice appears once", () => {
  const r = row({ from_token_address: TOKEN, to_token_address: USDT, from_token_amount: "3.06", to_token_amount: "2.59" });
  assert.equal(parseGtTrades([r, r], TOKEN).length, 1);
  const noTx = row({ tx_hash: "", from_token_address: TOKEN, to_token_address: USDT, from_token_amount: "1", to_token_amount: "1" });
  assert.equal(parseGtTrades([noTx, noTx], TOKEN).length, 2); // nothing to tell them apart by: keep both
});
