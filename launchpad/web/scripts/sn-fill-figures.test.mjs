// The token page's price and market cap are never older than the newest stored fill (2026-12-09). The live server's
// per-token stats stopped being recomputed for 80 minutes while fills kept landing in the store: $STARKPAD read
// $0.000046964 / $46,964 on the page against $0.0000407 / $40.7K on chain. Pinned here:
//  1. fillFigures: the newest landed fill's after-trade price replaces the stats' price when the fill is not older than
//     the stats; market cap and FDV move by the same ratio; older fills, pending rows, fills with no main-pool price
//     and absurd jumps change nothing;
//  2. the API answer uses it with the stats' own read time (not the row's write time); a copy that was not recomputed
//     is never published to the price bus again, and never drives the "tape is behind" check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const L = await import(WEB + "lib/starknet/liveApply.ts");
const stats = { priceUsd: 0.000046964, priceNative: 0.00084, mcapUsd: 46_964, fdvUsd: 46_964, liquidityUsd: 9_000 };
const T0 = 1_796_772_903_000; // the stats were read at 23:35:03

test("a fill that landed after the stats were read sets the price, cap and FDV", () => {
  const out = L.fillFigures(stats, T0, [
    { time: T0 / 1000 - 600, priceAfterUsd: 0.00005 },
    { time: T0 / 1000 + 3_000, priceAfterUsd: 0.0000407 },
    { time: T0 / 1000 + 1_000, priceAfterUsd: 0.000044 },
  ]);
  assert.equal(out.priceUsd, 0.0000407, "the newest fill by time, wherever it sits in the list");
  assert.ok(Math.abs(out.mcapUsd - 40_700) < 1, `cap ${out.mcapUsd}`);
  assert.ok(Math.abs(out.fdvUsd - 40_700) < 1);
  assert.ok(Math.abs(out.priceNative - 0.00084 * (0.0000407 / 0.000046964)) < 1e-12);
  assert.equal(out.liquidityUsd, 9_000, "nothing else moves");
  assert.notEqual(out, stats, "a new object: the stored copy is never edited");
  assert.equal(stats.priceUsd, 0.000046964);
});

test("two fills in one block: the later row wins", () => {
  const t = T0 / 1000 + 50;
  assert.equal(L.fillFigures(stats, T0, [{ time: t, priceAfterUsd: 0.00004 }, { time: t, priceAfterUsd: 0.000041 }]).priceUsd, 0.000041);
});

test("what changes nothing", () => {
  const same = (fills, s = stats, at = T0) => assert.equal(L.fillFigures(s, at, fills), s);
  same([]);
  same([{ time: T0 / 1000 - 60, priceAfterUsd: 0.00004 }]); // landed a minute before the stats were read: already in them
  same([{ time: T0 / 1000 + 60 }]); // no main-pool price on the fill
  same([{ time: T0 / 1000 + 60, priceAfterUsd: 0 }, { time: T0 / 1000 + 61, priceAfterUsd: NaN }, { time: T0 / 1000 + 62, priceAfterUsd: Infinity }]);
  same([{ time: T0 / 1000 + 60, priceAfterUsd: 0.00004, pending: true }]); // never a row before its success receipt
  same([{ time: T0 / 1000 + 60, priceAfterUsd: 0.000046964 }]); // same price
  same([{ time: T0 / 1000 + 60, priceAfterUsd: 0.01 }]); // 213x: not a price
  same([{ time: T0 / 1000 + 60, priceAfterUsd: 0.0000001 }]); // 1/470: not a price
  same([{ time: T0 / 1000 + 60, priceAfterUsd: 0.00004 }], { ...stats, priceUsd: 0 }); // no price to scale from
});

test("a fill within the block-lag margin before the read still counts", () => {
  // its block's timestamp is up to ~6 s older than the moment "latest" first shows the block
  assert.equal(L.FILL_MARGIN_MS, 8_000);
  assert.equal(L.fillFigures(stats, T0, [{ time: T0 / 1000 - 5, priceAfterUsd: 0.00004 }]).priceUsd, 0.00004);
  assert.equal(L.fillFigures(stats, T0, [{ time: T0 / 1000 - 8, priceAfterUsd: 0.00004 }]), stats);
});

test("the indexer: the answer lays fills over the stats; a stale copy is not published or health-checked", () => {
  const src = readFileSync(WEB + "lib/server/tradeIndexer.ts", "utf8");
  const ans = src.slice(src.indexOf("export function terminalAnswer"), src.indexOf("export function terminalOlderAnswer"));
  assert.match(ans, /fillFigures\(rest\.stats, Number\(rest\.at\) \|\| 0, body\.trades/, "the stats' own read time, not snap.at");
  assert.match(ans, /chain === "starknet" && kind === "term" && rest\.stats \?/);
  assert.match(ans, /\{ \.\.\.\(rest as TerminalData\), stats, trades: body\.trades/);
  const snap = src.slice(src.indexOf("async function snapshot"), src.indexOf("function snFreshCopy"));
  assert.match(snap, /d\.stats\.priceUsd > 0 && snFreshCopy\(st\.id, d\.at\)\) \{\s*publishPrice\(/, "only a newly computed copy is published");
  const th = src.slice(src.indexOf("function tapeHealth"), src.indexOf("async function settlePending"));
  assert.match(th, /if \(!\(Date\.now\(\) - d\.at < 300_000\)\) return;/);
  assert.ok(th.indexOf("d.at < 300_000") < th.indexOf("tapeLag("), "checked before anything is read");
});
