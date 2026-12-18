#!/usr/bin/env node
// lib/terminalMove.ts: Sui and Aptos mainnet in the terminal (coin types, short forms, ids).
import assert from "node:assert/strict";
import test from "node:test";
import { moveAddr, moveCoinType, moveTokenId, moveShort, isMoveCoinType, moveTxId, baseUnits, isMoveTerminalChain, moveExplorer } from "../lib/terminalMove.ts";
import { parseGtTrades } from "../lib/terminalGt.ts";

const APT_LONG = "0x0000000000000000000000000000000000000000000000000000000000000001::aptos_coin::AptosCoin";

test("coin types normalise to the full address; names keep their case", () => {
  assert.equal(moveCoinType("0x1::aptos_coin::AptosCoin"), APT_LONG);
  assert.equal(moveCoinType("0x2::sui::SUI"), "0x" + "0".repeat(63) + "2::sui::SUI");
  assert.equal(moveCoinType("0X2::sui::SUI"), ""); // "0X" is not a Move address prefix
  assert.equal(moveCoinType("0xDEEB7A4662EEC9F2F3DEF03FB937A663DDDAA2E215B8078A284D026B7946C270::deep::DEEP"), "0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP");
  for (const bad of ["0x1::aptos_coin", "0x1::a::B::C", "0x1::1bad::X", "0xzz::m::N", "0x1::m::N<T>", ""]) assert.equal(moveCoinType(bad), "", bad);
  assert.equal(isMoveCoinType("0x1::aptos_coin::AptosCoin"), true);
});

test("token ids: a coin type, else a bare (FA) address", () => {
  assert.equal(moveTokenId("0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b"), "0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b");
  assert.equal(moveTokenId("0x1"), "0x" + "0".repeat(63) + "1");
  assert.equal(moveAddr("nope"), "");
});

test("indexers get the SHORT form (Dexscreener finds nothing for the padded one)", () => {
  assert.equal(moveShort(APT_LONG), "0x1::aptos_coin::AptosCoin");
  assert.equal(moveShort("0x" + "0".repeat(64) + "::m::N"), "0x0::m::N");
  assert.equal(moveShort("0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b"), "0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b");
});

test("tx ids: Aptos hex hashes and Sui base58 digests; anything else blanked", () => {
  assert.equal(moveTxId("0x" + "AB".repeat(32)), "0x" + "ab".repeat(32));
  assert.equal(moveTxId("AsY9kNb6XKxh8QS2okYZqPSS72SQQbJsmSscu5AAbcde"), "AsY9kNb6XKxh8QS2okYZqPSS72SQQbJsmSscu5AAbcde");
  assert.equal(moveTxId("javascript:alert(1)"), "");
});

test("GeckoTerminal Move trades match short and long forms of the same coin", () => {
  const rows = [{ attributes: { block_timestamp: "2026-10-10T16:00:00Z", from_token_address: "0x1::aptos_coin::AptosCoin", to_token_address: "0xbae2::usdc::USDC", from_token_amount: "10", to_token_amount: "44", price_from_in_usd: "4.4", volume_in_usd: "44", tx_hash: "0x" + "cd".repeat(32), tx_from_address: "0xabc" } }];
  const [t] = parseGtTrades(rows, APT_LONG, { ids: { token: moveTokenId, trader: moveAddr, tx: moveTxId } });
  assert.equal(t.side, "sell");
  assert.equal(t.tokenAmount, 10);
  assert.equal(t.trader, "0x" + "0".repeat(61) + "abc");
});

test("supply values, chain keys and explorer links", () => {
  assert.equal(baseUnits("9964777103473703"), 9964777103473703n);
  assert.equal(baseUnits(42), 42n);
  for (const bad of ["1.5", "-1", "", null, "1e9"]) assert.equal(baseUnits(bad), null);
  assert.equal(isMoveTerminalChain("sui-mainnet"), true);
  assert.equal(isMoveTerminalChain("sui"), false); // the app's sui key is the TESTNET launchpad
  assert.equal(moveExplorer("aptos-mainnet").token("0x357b"), "https://explorer.aptoslabs.com/fungible_asset/0x357b?network=mainnet");
  assert.equal(moveExplorer("aptos-mainnet").token("0x" + "0".repeat(63) + "1::aptos_coin::AptosCoin"), "https://explorer.aptoslabs.com/coin/0x1::aptos_coin::AptosCoin?network=mainnet");
  assert.match(moveExplorer("sui-mainnet").tx("abc"), /suivision\.xyz\/txblock\/abc$/);
});
