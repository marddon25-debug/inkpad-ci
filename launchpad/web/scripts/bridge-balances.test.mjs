// The unified bridge's balance helpers ("pick from what you hold"): token selection per chain,
// the balance key the picker and "your funds" both file under, and the display rule that never
// rounds a dust holding to 0. Offline + pure. The live proof that the server reader returns real
// balances (Multicall3 EVM + Solana getTokenAccountsByOwner, null on an unreadable chain) is in
// the agent's report.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const { balanceKey, tokensForChain, fmtBalance, hasBalance } = await import("../lib/bridge/balances.ts");
const { ARC_ID, RELAY_SOLANA } = await import("../lib/bridge/route.ts");

test("the balance key is chainId:SYMBOL and is case-insensitive on the symbol", () => {
  assert.equal(balanceKey({ chainId: 8453, symbol: "usdc" }), "8453:USDC");
  assert.equal(balanceKey({ chainId: ARC_ID, symbol: "USDC" }), `${ARC_ID}:USDC`);
});

test("tokensForChain returns the catalog tokens on a chain, and merges by-address extras once", () => {
  const arc = tokensForChain(ARC_ID);
  assert.ok(arc.length >= 1 && arc.every((t) => t.chainId === ARC_ID));
  const base = tokensForChain(8453);
  assert.ok(base.some((t) => t.symbol === "USDC"), "Base USDC is in the catalog");
  // An extra (by-address) token on a chain is appended; a duplicate of a curated one is not doubled.
  const extra = [{ chainId: 8453, chainName: "Base", vm: "evm", symbol: "DEGEN", currency: "0x4ed4e862860bed51a9570b96d89af5e1b0efefed", decimals: 18, isArc: false }];
  const merged = tokensForChain(8453, extra);
  assert.equal(merged.filter((t) => t.symbol === "DEGEN").length, 1, "the added token appears exactly once");
  assert.equal(merged.length, base.length + 1);
  const dupe = tokensForChain(8453, [{ ...base[0] }]);
  assert.equal(dupe.length, base.length, "an extra that duplicates a curated token is not added twice");
});

test("Solana is selectable by its catalog id", () => {
  const sol = tokensForChain(RELAY_SOLANA);
  assert.ok(sol.some((t) => t.symbol === "USDC") && sol.some((t) => t.symbol === "SOL"));
});

test("fmtBalance never rounds a dust holding to 0 and formats sensibly", () => {
  assert.equal(fmtBalance("0", 6), "0");
  assert.equal(fmtBalance(0n, 18), "0");
  assert.equal(fmtBalance("1000000", 6), "1", "1 USDC");
  assert.equal(fmtBalance("1234560000", 6), "1,234.56");
  assert.equal(fmtBalance("1", 18), "<0.0001", "a dust balance is shown, never 0");
  assert.equal(fmtBalance("not a number", 6), "0");
});

test("hasBalance is true only for a positive raw amount", () => {
  assert.equal(hasBalance("1"), true);
  assert.equal(hasBalance("0"), false);
  assert.equal(hasBalance(undefined), false);
  assert.equal(hasBalance("garbage"), false);
});
