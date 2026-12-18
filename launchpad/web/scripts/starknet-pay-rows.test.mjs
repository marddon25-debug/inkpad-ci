// "Pay with" picker rows (lib/starknet/payRows.ts + PayPicker / pay-balances wiring): only what the wallets hold,
// by USD value, zero and unknown balances hidden, STRK (the default) always present, unroutable rows kept with a reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const R = await import("../lib/starknet/payRows.ts");

const sn = (symbol, amount, usd) => ({ key: `sn:${symbol}`, symbol, chain: "Starknet", chainKey: "STARKNET", chainLogo: "/sn.svg", amount, usd });
const x = (chainKey, chain, symbol, amount, usd) => ({ key: `x:${chainKey}:${symbol}`, symbol, chain, chainKey, chainLogo: "/c.svg", amount, usd });
const STRK0 = sn("STRK", 0, 0);

test("held rows only, sorted by USD value, biggest first", () => {
  const rows = R.buildPayRows({
    starknet: [sn("ETH", 0.01, 30), sn("USDC", 0, 0)],
    other: [x("BASE_MAINNET", "Base", "USDC", 250, 250), x("ETHEREUM_MAINNET", "Ethereum", "ETH", 0, 0), x("SOLANA_MAINNET", "Solana", "SOL", 2, 400), x("BSC_MAINNET", "BNB Chain", "BNB", undefined, undefined)],
  });
  assert.deepEqual(rows.map((r) => r.key), ["x:SOLANA_MAINNET:SOL", "x:BASE_MAINNET:USDC", "sn:ETH"]);
  assert.ok(rows.every((r) => r.available));
});

test("zero and unread balances are hidden; NaN never counts as held", () => {
  const rows = R.buildPayRows({ starknet: [sn("ETH", 0), sn("X", Number.NaN)], other: [x("BASE_MAINNET", "Base", "ETH", undefined), x("ARC_MAINNET", "Arc", "USDC", 0, 0)] });
  assert.deepEqual(rows, []);
});

test("STRK, the default, always has a row (even at zero), marked default; the current pick stays", () => {
  const rows = R.buildPayRows({ starknet: [], other: [x("BASE_MAINNET", "Base", "USDC", 10, 10)], defaultRow: STRK0, current: "x:ETHEREUM_MAINNET:ETH" });
  assert.deepEqual(rows.map((r) => r.key), ["x:BASE_MAINNET:USDC", "sn:STRK"]);
  assert.equal(rows.find((r) => r.key === "sn:STRK").isDefault, true);
  assert.ok(rows.find((r) => r.key === "sn:STRK").available);
  // a held STRK keeps its balance and still carries the mark
  const held = R.buildPayRows({ starknet: [sn("STRK", 100, 15)], other: [], defaultRow: STRK0 });
  assert.equal(held.length, 1);
  assert.equal(held[0].amount, 100);
  assert.equal(held[0].isDefault, true);
  // the current pick is kept even when its balance went to zero
  const cur = R.buildPayRows({ starknet: [], other: [x("BASE_MAINNET", "Base", "ETH", 0, 0)], current: "x:BASE_MAINNET:ETH" });
  assert.equal(cur.length, 1);
});

test("unroutable rows stay, greyed, with the reason, after the available ones", () => {
  const rows = R.buildPayRows({
    starknet: [sn("STRK", 5, 1)],
    other: [x("ARC_MAINNET", "Arc", "USDC", 900, 900), x("BASE_MAINNET", "Base", "ETH", 0.0001, 0.3), x("BASE_MAINNET", "Base", "USDC", 20, 20)],
    dead: new Set(["x:ARC_MAINNET:USDC"]),
  });
  assert.deepEqual(rows.map((r) => r.key), ["x:BASE_MAINNET:USDC", "sn:STRK", "x:ARC_MAINNET:USDC", "x:BASE_MAINNET:ETH"]);
  const arc = rows.find((r) => r.key === "x:ARC_MAINNET:USDC");
  assert.equal(arc.available, false);
  assert.equal(arc.reason, "No route from Arc to Starknet right now");
  const dust = rows.find((r) => r.key === "x:BASE_MAINNET:ETH");
  assert.equal(dust.available, false);
  assert.equal(dust.reason, R.UNAVAILABLE.dust);
  // Starknet rows are never bridge-dust (a swap, not a bridge)
  assert.ok(rows.find((r) => r.key === "sn:STRK").available);
});

test("unknown USD sorts after priced rows; ties by amount", () => {
  const rows = R.buildPayRows({ starknet: [sn("AAA", 1000, undefined), sn("BBB", 1, 2)], other: [x("SOLANA_MAINNET", "Solana", "USDT", 3, undefined), x("SOLANA_MAINNET", "Solana", "USDC", 3, 3)] });
  assert.deepEqual(rows.map((r) => r.key), ["x:SOLANA_MAINNET:USDC", "sn:BBB", "sn:AAA", "x:SOLANA_MAINNET:USDT"]);
});

test("raw amounts: exact whole part, floored fraction, unread = undefined", () => {
  assert.equal(R.chainAmount("1500000", 6), 1.5);
  assert.equal(R.chainAmount("999999999999999999", 18), 0.999999999);
  assert.equal(R.chainAmount("0", 6), 0);
  assert.equal(R.chainAmount(null, 6), undefined);
  assert.equal(R.chainAmount("0x10", 6), undefined);
});

test("wiring: one batched background read, picker uses the rows, greys unavailable, no per-token probes", () => {
  const pp = read("components/starknet/PayPicker.tsx");
  assert.match(pp, /usePayBalances\(pay \? evm : null, pay \? sol : null\)/);
  assert.match(pp, /buildPayRows\(\{ starknet: snIn, other: ALL_CHAIN_SOURCES\.map\(chainRow\), dead, defaultRow:/);
  assert.match(pp, /disabled=\{!r\.available\}/);
  assert.match(pp, /data-pick-default/);
  assert.doesNotMatch(pp, /useSourceBalance|function Probe/, "no per-token reads");
  assert.doesNotMatch(pp, /<img\s/);
  const hook = read("lib/client/payBalances.ts");
  assert.match(hook, /requestIdleCallback/, "starts after the page settled");
  assert.match(hook, /PAY_BAL_EVERY_MS = 30_000/);
  const srv = read("lib/server/starknet/payBalances.ts");
  assert.match(srv, /aggregate3/, "Multicall3 per EVM chain");
  assert.match(srv, /TTL_MS = 15_000/, "cached briefly");
  assert.match(srv, /getTokenAccountsByOwner/);
  assert.doesNotMatch(srv, /process\.env/, "keyless: public nodes only (Solana's list comes from srcswap)");
  // the cross-chain pick executes through the existing Pay-with route (BridgeAny compact: amount out, fee, ETA)
  const sb = read("components/starknet/SwapBox.tsx");
  assert.match(sb, /<BridgeAny compact key=/);
  const ba = read("components/starknet/BridgeAny.tsx");
  assert.match(ba, /about \$\{fmtT\(route\.seconds\)\} · fee \$\{fmtUsd\(route\.feeUsd\)\}/);
  assert.match(ba, /never shown as a trade before it lands/);
});
