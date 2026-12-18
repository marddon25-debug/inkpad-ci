// Pasted-token classification for the unified bridge: one classifier shared by the API route,
// the client helper and the picker. Offline + pure. The live proof that LI.FI /token actually
// resolves an EVM token AND a Solana SPL mint by address is in the agent's report (li.quest,
// 2026-10-22: Base DEGEN 0x4ed4…efed -> {DEGEN,18}; Solana BONK DezX…B263 -> {Bonk,5}).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const { classifyTokenAddress, looksLikeTokenAddress, isTokenAddressForChain, CATALOG_SOLANA_ID, LIFI_SOLANA_ID } =
  await import("../lib/bridge/token.ts");

const EVM = "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed"; // Base DEGEN
const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"; // Solana BONK

test("classifies an EVM token address and a Solana mint, rejects junk", () => {
  assert.equal(classifyTokenAddress(EVM), "evm");
  assert.equal(classifyTokenAddress(MINT), "svm");
  assert.equal(classifyTokenAddress("  " + EVM + "  "), "evm", "trims whitespace");
  assert.equal(classifyTokenAddress("0x1234"), null, "too short for EVM");
  assert.equal(classifyTokenAddress("not an address"), null, "space breaks base58");
  assert.equal(classifyTokenAddress(""), null);
  assert.equal(looksLikeTokenAddress(EVM), true);
  assert.equal(looksLikeTokenAddress("hello"), false);
});

test("an address is only valid for the matching VM's chain (fail closed, never the wrong VM)", () => {
  assert.equal(isTokenAddressForChain(8453, EVM), true, "EVM address on an EVM chain");
  assert.equal(isTokenAddressForChain(CATALOG_SOLANA_ID, MINT), true, "mint on the Solana catalog id");
  assert.equal(isTokenAddressForChain(8453, MINT), false, "a mint is not an EVM-chain token");
  assert.equal(isTokenAddressForChain(CATALOG_SOLANA_ID, EVM), false, "an EVM address is not a Solana mint");
});

test("the Solana ids are distinct: the catalog uses Relay's, LI.FI uses its own", () => {
  assert.equal(CATALOG_SOLANA_ID, 792703809);
  assert.equal(LIFI_SOLANA_ID, 1151111081099710);
  assert.notEqual(CATALOG_SOLANA_ID, LIFI_SOLANA_ID);
});
