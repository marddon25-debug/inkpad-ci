import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { bridgedAccounts, holdingsLine, isSolanaAddress } = await import("../lib/starknet/earlierFunds.ts");
const SRC = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";
const row = (dst, o = {}) => ({ swap: { source_address: SRC, destination_address: dst, destination_network: { name: "STARKNET_MAINNET" }, status: "completed", ...o } });

test("accounts this Solana wallet bridged to: completed, Starknet, not the current one, no duplicates", () => {
  const A = "0x0068a99b00d1cf0768d5d2b4d843fa0ce29a9d6546907f315f1e1757b055f408", B = "0x6c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
  const rows = { data: [row(A), row("0x68a99b00d1cf0768d5d2b4d843fa0ce29a9d6546907f315f1e1757b055f408"), row(B), row("0x5", { status: "failed" }), row("0x6", { destination_network: { name: "BASE_MAINNET" } }), row("0x7", { source_address: "other" }), row(SRC)] };
  assert.deepEqual(bridgedAccounts(rows, SRC, null), [A, "0x" + BigInt(B).toString(16).padStart(64, "0")]);
  assert.deepEqual(bridgedAccounts(rows, SRC, B), [A]);
  assert.deepEqual(bridgedAccounts(null, SRC, null), []);
  assert.deepEqual(bridgedAccounts({ data: "x" }, SRC, null), []);
});

test("holdings line: only what is held, biggest first, at most 4", () => {
  const line = holdingsLine([{ symbol: "STRK", amount: 9.4311, raw: "9431100373911706000", usd: 1 }, { symbol: "USDC", amount: 9.946921, raw: "9946921", usd: 9.95 }, { symbol: "ETH", amount: 0, raw: "0" }, { symbol: "STARKPAD", amount: 108005.1, raw: "1", usd: 0.2 }]);
  assert.equal(line, "9.95 USDC, 9.43 STRK, 108,005 STARKPAD");
  assert.equal(holdingsLine([{ symbol: "ETH", amount: 0, raw: "0" }]), "");
});

test("solana address check and the wiring", () => {
  assert.ok(isSolanaAddress(SRC));
  assert.ok(!isSolanaAddress("0xabc") && !isSolanaAddress(""));
  const r = readFileSync(new URL("../app/api/starknet/earlier-funds/route.ts", import.meta.url), "utf8");
  assert.match(r, /api\.layerswap\.io\/api\/v2\/explorer\//);
  assert.match(r, /rateLimit\(`sn:earlier:/);
  // owner 2026-12-10 (one address per wallet): the bridge-history banner is gone from the panel; old funds come back
  // through the card's one "Funds from before 9 Dec ... Recover" row (scripts/starknet-one-account.test.mjs)
  const w = readFileSync(new URL("../components/starknet/VirtualWallet.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(w, /<EarlierFunds|earlier-funds|Starknet accounts you bridged to from this wallet still hold funds/);
});
