// Any-token search (lib/tokenSearch.ts): query detection, ranking, de-duplication and flags.
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (/^\.\/(format|trendScore)$/.test(specifier) && context.parentURL?.includes("/lib/")) return nextResolve(`${specifier}.ts`, context);
  return nextResolve(specifier, context);
} });
const S = await import("../lib/tokenSearch.ts");
const NOW = 1_800_000_000;

test("the query's shape picks the chain family; text is the fallback", () => {
  assert.equal(S.detectQuery("0xd8309816135605eD7d36Af455C78523619692266").kind, "evm");
  assert.equal(S.detectQuery("5fFLbLNiuCFrhfK81kSoVCzfy9X1qP8drTaHv57zpump").kind, "solana");
  assert.equal(S.detectQuery("0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS").kind, "move");
  assert.equal(S.detectQuery("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d").kind, "starknet");
  assert.equal(S.detectQuery("EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs").kind, "ton");
  assert.equal(S.detectQuery("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t").kind, "tron");
  assert.deepEqual(S.detectQuery("  $pepe "), { kind: "text", q: "pepe" });
});

const hit = (o) => ({ chain: "ethereum", address: "0x" + "1".repeat(40), name: "Pepe", symbol: "PEPE", logo: "", priceUsd: 1, mcapUsd: 1e6, liquidityUsd: 1e5, vol24hUsd: 1e5, txns24h: 500, ours: false, href: "/", ...o });

test("ranking: address > exact ticker > prefix, then trend score; copycats of a major ticker sink", () => {
  const real = hit({ address: "0x6982508145454ce325ddbe47a25d4ec3d2311933", mcapUsd: 3e9, liquidityUsd: 3e7, vol24hUsd: 5e8, txns24h: 20_000 });
  const fake = hit({ address: "0x" + "2".repeat(40), mcapUsd: 2e6, liquidityUsd: 2e5, vol24hUsd: 9e6, txns24h: 9_000 });
  const prefix = hit({ symbol: "PEPECOIN", name: "Pepecoin", address: "0x" + "3".repeat(40) });
  const rank = (h) => S.rankHit({ ...h, flags: S.flagsFor(h) }, "pepe", NOW);
  assert.ok(rank(real) > rank(fake), "the real PEPE outranks a busier copycat");
  const busyFake = hit({ address: "0x" + "5".repeat(40), mcapUsd: 9e9, liquidityUsd: 9e8, vol24hUsd: 9e9, txns24h: 900_000 });
  const quietReal = hit({ address: "0x6982508145454ce325ddbe47a25d4ec3d2311933", mcapUsd: 1e5, liquidityUsd: 5e4, vol24hUsd: 100, txns24h: 3 });
  assert.ok(rank(quietReal) > rank(busyFake), "even a far busier copycat stays below the official contract");
  assert.ok(rank(fake) > rank(prefix), "an exact ticker still beats a prefix");
  assert.deepEqual(S.flagsFor(fake), ["not the official PEPE"]);
  assert.deepEqual(S.flagsFor(real), []);
  assert.ok(S.rankHit(real, real.address, NOW) >= 3000, "pasting the address is the top tier");
  const ours = hit({ symbol: "PAD", name: "pad", ours: true, liquidityUsd: 1_000, vol24hUsd: 0, txns24h: 0, mcapUsd: 1_000 });
  const theirs = hit({ symbol: "PAD", name: "pad", liquidityUsd: 1_000, vol24hUsd: 0, txns24h: 0, mcapUsd: 1_000, address: "0x" + "4".repeat(40) });
  assert.ok(S.rankHit(ours, "pad", NOW) > S.rankHit(theirs, "pad", NOW), "a UniPad launch wins a tie");
});

test("flags: low and unknown liquidity, never on our own launches for unknown", () => {
  assert.deepEqual(S.flagsFor(hit({ symbol: "FOO", liquidityUsd: 400 })), ["low liquidity"]);
  assert.deepEqual(S.flagsFor(hit({ symbol: "FOO", liquidityUsd: null })), ["liquidity unknown"]);
  assert.deepEqual(S.flagsFor(hit({ symbol: "FOO", liquidityUsd: null, ours: true })), []);
  assert.deepEqual(S.flagsFor(hit({ symbol: "usdc", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" })), [], "Base USDC is official");
});

test("one hit per chain and contract: the deepest pool, and our own launch over an indexer copy", () => {
  const a = { chain: "base", address: "0xAA", liquidityUsd: 10, ours: false };
  const b = { chain: "base", address: "0xaa", liquidityUsd: 900, ours: false };
  const c = { chain: "bsc", address: "0xaa", liquidityUsd: 5, ours: false };
  const d = { chain: "arc-mainnet", address: "0xbb", liquidityUsd: null, ours: true };
  const e = { chain: "arc-mainnet", address: "0xBB", liquidityUsd: 5_000, ours: false };
  const out = S.dedupeHits([a, b, c, d, e]);
  assert.equal(out.length, 3);
  assert.equal(out.find((x) => x.chain === "base").liquidityUsd, 900);
  assert.equal(out.find((x) => x.chain === "arc-mainnet").ours, true);
});
