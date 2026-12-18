// lib/server/deployScope.ts (2026-12-07 perf audit): STARKPad-only deploys can turn off UniPad-wide background work.
// Defaults must keep today's (Mac self-host) behaviour EXACTLY.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/server/deployScope.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("defaults: everything on, every chain indexed", () => {
  assert.equal(S.starknetOnly({}), false);
  assert.equal(S.warmScope({}), "all");
  assert.equal(S.indexerChains({}), null);
  for (const c of ["arc-mainnet", "starknet", "bsc-mainnet", "solana"]) assert.equal(S.indexesChain(c, {}), true);
  assert.equal(S.watcherOff("evm", {}), false);
  assert.equal(S.watcherOff("sui", {}), false);
});

test("existing flags keep their meaning", () => {
  assert.equal(S.warmScope({ CACHE_WARMER: "off" }), "off");
  assert.equal(S.watcherOff("evm", { CONDITION_WATCHER: "off" }), true);
  assert.equal(S.watcherOff("sui", { SUI_CONDITION_WATCHER: "off" }), true);
  assert.equal(S.watcherOff("evm", { SUI_CONDITION_WATCHER: "off" }), false);
});

test("new flags: CACHE_WARMER=starknet, TRADE_INDEXER_CHAINS, STARKNET_ONLY", () => {
  assert.equal(S.warmScope({ CACHE_WARMER: "starknet" }), "starknet");
  const env = { TRADE_INDEXER_CHAINS: "starknet, Arc-Mainnet" };
  assert.equal(S.indexesChain("starknet", env), true);
  assert.equal(S.indexesChain("arc-mainnet", env), true);
  assert.equal(S.indexesChain("bsc-mainnet", env), false);
  const only = { STARKNET_ONLY: "1" };
  assert.equal(S.warmScope(only), "starknet");
  assert.equal(S.indexesChain("starknet", only), true);
  assert.equal(S.indexesChain("arc-mainnet", only), false);
  assert.equal(S.watcherOff("evm", only), true);
  assert.equal(S.watcherOff("sui", only), true);
  assert.equal(S.warmScope({ STARKNET_ONLY: "1", CACHE_WARMER: "off" }), "off", "off still wins");
  assert.equal(S.indexesChain("arc-mainnet", {}), true, "the memo follows the env, not the last call");
});

test("the boot modules and the indexer are wired to it", () => {
  assert.match(src("lib/server/live/conditionsBoot.ts"), /watcherOff\("evm"\)/);
  assert.match(src("lib/server/sui/conditionsBoot.ts"), /watcherOff\("sui"\)/);
  const w = src("lib/server/warmBoot.ts");
  assert.match(w, /const scope = warmScope\(\);\s*if \(started \|\| scope === "off"\) return;/);
  assert.match(w, /if \(scope === "starknet"\) return warmStarknet\(\);/);
  const ix = src("lib/server/tradeIndexer.ts");
  assert.equal((ix.match(/indexesChain\(/g) ?? []).length, 6, "resume, followers, stream jobs, seed chains, curve seed, STARKPad launches seed");
  assert.doesNotMatch(src("lib/server/deployScope.ts"), /^import\s|from "next/m, "instrumentation-time modules import it");
});

test("fly/heroshi.toml documents the flags but does not set them yet", () => {
  const t = src("fly/heroshi.toml");
  for (const f of ["STARKNET_ONLY", "CACHE_WARMER", "TRADE_INDEXER_CHAINS", "CONDITION_WATCHER", "SUI_CONDITION_WATCHER"]) {
    assert.match(t, new RegExp(`#.*${f}`), f);
    assert.doesNotMatch(t, new RegExp(`^\\s*${f}\\s*=`, "m"), `${f} must not be set yet`);
  }
});
