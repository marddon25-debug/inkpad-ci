// Layerswap refuses routes that contain a swap unless the order carries a refund address
// ("Please provide a refund address for routes containing swap operation", seen live 2026-12-11).
// The order must name the user's OWN source-chain address, and never invent one.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../lib/server/starknet/bridge.ts", import.meta.url), "utf8");

test("a bridge order carries the user's own source address as refund_address", () => {
  assert.match(src, /refund_address: refundAddress/);
  // out of Starknet: the Starknet account; in: the connected EVM or Solana wallet; else none
  assert.match(src, /const refundAddress = p\.direction === "out" \? p\.starknet : \(otherType === "evm" && \/\^0x\[0-9a-fA-F\]\{40\}\$\/\.test\(p\.other\)\) \|\| solWallet \? p\.other : "";/);
  assert.match(src, /\.\.\.\(refundAddress \? \{ refund_address: refundAddress \} : \{\}\)/);
});
