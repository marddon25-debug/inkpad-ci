// CCTP multisender to Starknet (slice 4, 2026-12-06): USDC from an EVM chain to many Starknet addresses.
// Pins the safety properties: exact (never unlimited) approval, server-built burns and server-checked mints,
// a recipient cap, receipts checked for Circle's burn event, transfers saved before their receipt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../components/tools/StarknetCctpMulti.tsx", import.meta.url), "utf8");
const tools = readFileSync(new URL("../components/tools/StarknetTools.tsx", import.meta.url), "utf8");

test("approval: exactly the run's total, once; never unlimited", () => {
  assert.match(src, /approveData\(b\.approval\.spender, plan\.total\)/);
  assert.doesNotMatch(src, /maxUint256|2n \*\* 256n|0xffffffff|MaxUint/i);
  assert.match(src, /if \(cur < plan\.total\)/);
});

test("burns built and fee-checked by the server; mints checked by the server per recipient", () => {
  assert.match(src, /postJson<[^>]+>\("\/api\/starknet\/route", \{ cctpBurn: \{ chainId: chain\.id, amount: String\(row\.raw\), starknet: row\.to, mode \} \}\)/);
  assert.match(src, /cctpStatus=\$\{x\.tx\}&domain=\$\{x\.domain\}&starknet=\$\{x\.to\}/);
  assert.match(src, /st\.status === "ready" && st\.calls\?\.length === 1/, "one checked receive_message per transfer");
  assert.match(src, /preflight\(p, btx, "The Circle burn"\)/);
});

test("limits and recovery: 50 recipients per run, 10 mints per Starknet tx, burn event required, saved before the receipt", () => {
  assert.match(src, /export const CCTP_MULTI_MAX = 50;/);
  assert.match(src, /export const CCTP_MINTS_PER_TX = 10;/);
  assert.match(src, /g\.topics\[0\]\?\.toLowerCase\(\) === DFB_TOPIC/);
  assert.match(src, /put\(\[\.\.\.sentRef\.current, rec\]\); \/\/ saved before the receipt/);
  assert.match(src, /parseBulk\(list, 6, each\)/, "USDC has 6 decimals");
  // balance checked against the whole run before anything is signed
  assert.match(src, /have < plan\.total\) throw new Error/);
});

test("wired as a Starknet tools tab, no key or secret handling", () => {
  assert.match(tools, /\["cctp", "USDC from other chains"\]/);
  assert.match(tools, /\{tab === "cctp" && <StarknetCctpMulti \/>\}/);
  assert.doesNotMatch(src, /privateKey|secret|mnemonic/i);
});
