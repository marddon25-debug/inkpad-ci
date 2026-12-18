// A Starknet token's tape hole (2026-12-16, $Launchy 0x03663d81…fd1: stored trades on Dec 8 to 07:22 UTC, then none
// until Dec 15 12:03 while the pool traded all week) is found and read in from the chain, forward, in bounded steps,
// for viewed tokens only, stored without any live publish, and never read twice (lib/starknet/tapeHole.ts,
// lib/server/tradeIndexer.ts snFillHole).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const H = await import(WEB + "lib/starknet/tapeHole.ts");

const DEC8 = Date.UTC(2026, 11, 8, 7, 22) / 1000;
const DEC15 = Date.UTC(2026, 11, 15, 12, 3) / 1000;
const NOW = Date.UTC(2026, 11, 16, 15, 40) / 1000;

test("finds the $Launchy hole (Dec 8 -> Dec 15) and not quiet spells", () => {
  const rows = [
    { time: DEC8 - 600, txHash: "0x1" },
    { time: DEC8, txHash: "0x2" },
    { time: DEC15, txHash: "0x3" },
    { time: DEC15 + 300, txHash: "0x4" },
    // then trades every 2 h up to now (like the tape after the catch-up)
    ...Array.from({ length: 14 }, (_, i) => ({ time: DEC15 + 300 + (i + 1) * 7200, txHash: "0x" + (100 + i).toString(16) })),
    { time: NOW - 60, txHash: "0x5" },
  ];
  const h = H.tapeHole(rows, { nowS: NOW });
  assert.deepEqual(h, { fromS: DEC8, toS: DEC15, fromTx: "0x2", toTx: "0x3", key: "0x2>0x3" });
  // any order in, same answer
  assert.deepEqual(H.tapeHole([...rows].reverse(), { nowS: NOW }), h);
  // read through once: never again
  assert.equal(H.tapeHole(rows, { nowS: NOW, done: ["0x2>0x3"] }), null);
  // a 5 h quiet spell is not a hole
  assert.equal(H.tapeHole([{ time: NOW - 5 * 3600, txHash: "0xa" }, { time: NOW, txHash: "0xb" }], { nowS: NOW }), null);
  // pending rows and rows without a transaction never bound a hole
  assert.equal(H.tapeHole([{ time: DEC8, txHash: "0x1", pending: true }, { time: DEC15, txHash: "0x2" }], { nowS: NOW }), null);
  assert.equal(H.tapeHole([{ time: DEC8 }, { time: DEC15, txHash: "0x2" }], { nowS: NOW }), null);
  // older than the lookback: left alone
  assert.equal(H.tapeHole([{ time: NOW - 60 * 86400, txHash: "0x1" }, { time: NOW - 40 * 86400, txHash: "0x2" }], { nowS: NOW }), null);
  assert.equal(H.tapeHole([], { nowS: NOW }), null);
});

test("the newest hole first, then the next once it is done", () => {
  const rows = [{ time: 1000, txHash: "0xa" }, { time: 1000 + 7 * 3600, txHash: "0xb" }, { time: 1000 + 20 * 3600, txHash: "0xc" }];
  const now = 1000 + 21 * 3600;
  assert.equal(H.tapeHole(rows, { nowS: now }).key, "0xb>0xc");
  assert.equal(H.tapeHole(rows, { nowS: now, done: ["0xB>0xC"] }).key, "0xa>0xb", "keys compare case-blind");
});

test("bounded forward steps that never skip a block", () => {
  assert.deepEqual(H.holeStep(100, 50_000, 20_000), [100, 20_099]);
  assert.deepEqual(H.holeStep(40_100, 50_000, 20_000), [40_100, 50_000]);
  assert.equal(H.holeStep(50_001, 50_000, 20_000), null);
  // every transaction taken: past the range; some left: from the first one left (its block read again, deduped)
  assert.equal(H.holeNext([100, 20_099], [150, 160, 170], 3), 20_100);
  assert.equal(H.holeNext([100, 20_099], [150, 160, 170], 2), 170);
  assert.equal(H.holeNext([100, 20_099], [], 0), 20_100);
  // remembered keys: deduped, bounded, newest last
  assert.deepEqual(H.holeDone(["a", "b"], "A"), ["b", "a"]);
  assert.equal(H.holeDone(Array.from({ length: 250 }, (_, i) => "k" + i), "new").length, H.HOLE_DONE_MAX);
});

test("indexer wiring: viewed tokens only, history stored without live publish, one at a time", () => {
  const src = readFileSync(WEB + "lib/server/tradeIndexer.ts", "utf8");
  const fn = src.slice(src.indexOf("async function snFillHole("), src.indexOf("/** The watch fell more than its window behind"));
  assert.ok(fn.length > 200, "snFillHole exists");
  assert.match(fn, /tapeHole\(/);
  assert.match(fn, /holeStep\(p\.lo, p\.hi, SN_HOLE_BLOCKS\)/);
  assert.match(fn, /landedTradesOf\(/, "priced like the watch's trades");
  assert.match(fn, /record\(st, /, "stored");
  assert.doesNotMatch(fn, /snIngest\(|publishPrice|publishTrade|publishBigBuy/, "an old trade is never a live price, flash or big buy");
  assert.match(fn, /snHole\.busy/, "one hole read on the server at a time");
  assert.match(fn, /isLeader\(\)/, "the leader only");
  assert.match(fn, /metaPut\(metaKey/, "a hole read through is remembered");
  assert.match(src, /\(hot \|\| termHot\(st, now\)\) && snIngestOn\(\)\) void snFillHole\(st\)/, "viewed tokens only, behind the run");
});
