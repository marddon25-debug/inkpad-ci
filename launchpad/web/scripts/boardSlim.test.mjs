// The board's polled answer (2026-12-07 perf audit): full sparks for the first 100 other-pad tokens, every row kept.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { slimExternal, sparksFor, SPARK_KEEP } = await import("../lib/starknet/boardSlim.ts");
const { boardRows } = await import("../lib/starknet/boardRows.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NOW = 1_800_000_000;
const tok = (i) => ({
  token: "0x" + (i + 1).toString(16), name: `T${i}`, symbol: `T${i}`, logo: "", quoteSymbol: "STRK",
  mcapUsd: 1000 + i, volume24hUsd: 5000 - i, change24hPct: 1, holders: 10, trades24h: 3, createdAt: 1, lastTradeAt: NOW - 60,
  spark: Array.from({ length: 40 }, (_, k) => [NOW - 30_000 + k * 750, 1 + ((i + k) % 7) / 10]),
});

test("first SPARK_KEEP keep their spark; the rest keep their row with the last point and the same changes", () => {
  const ext = Array.from({ length: 130 }, (_, i) => tok(i));
  const slim = slimExternal(ext, SPARK_KEEP, NOW);
  assert.equal(slim.length, 130, "every token stays (search, sort, counts)");
  assert.equal(slim[99], ext[99]);
  assert.equal(slim[100].sparkCut, true);
  assert.equal(slim[100].spark.length, 1);
  assert.deepEqual(slim[100].spark[0], ext[100].spark.at(-1));
  // what the board (TerminalBoard / search) computes from the slim rows = what it computed from the full ones
  const full = boardRows(ext, [], [], 0.5, NOW), cut = boardRows(slim, [], [], 0.5, NOW);
  for (const k of ["priceUsd", "ch5m", "ch1h", "ch6h", "ch24h", "volUsd", "mcapUsd", "symbol", "token"]) {
    assert.deepEqual(cut.map((r) => r[k]), full.map((r) => r[k]), k);
  }
  assert.ok(JSON.stringify(slim).length < JSON.stringify(ext).length * 0.85);
});

test("sparksFor answers the asked tokens' full sparks (address form-insensitive, capped)", () => {
  const ext = [tok(0), tok(1), tok(2)];
  const got = sparksFor(ext, ["0x0002", "0x3", "0xdead"]);
  assert.deepEqual(Object.keys(got).sort(), ["0x2", "0x3"]);
  assert.equal(got["0x2"].length, 40);
});

test("route slims (full=1 opts out) and serves ?sparks=; the board fetches cut sparks for shown cards", () => {
  const r = src("app/api/starknet/launches/route.ts");
  assert.match(r, /u\.searchParams\.get\("full"\) === "1" \? board : \{ \.\.\.board, external: slimExternal\(board\.external\) \}/);
  assert.match(r, /sparksFor\(board\.external,/);
  const b = src("components/starknet/LaunchBoard.tsx");
  assert.match(b, /\/api\/starknet\/launches\?sparks=\$\{ask\}/);
  assert.match(b, /<ExternalGrid list=\{others\.slice\(/);
});
