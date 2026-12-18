// Landed-trade flashes on the terminal tape (lib/tapeFlash.ts, owner 2026-12-07 "when buys land, it needs to be flashy").
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const F = await import("../lib/tapeFlash.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const NOW = 1_800_000_000;
const row = (i, o = {}) => ({ key: `k${i}`, txHash: `0x${i.toString(16)}`, side: "buy", valueUsd: 10, time: NOW - 5, ...o });

test("the initial history load never flashes; rows arriving after it do", () => {
  const st = F.newFlashState();
  const hist = Array.from({ length: 40 }, (_, i) => row(i));
  assert.equal(F.pickFlashes(st, hist, NOW, true).size, 0, "first settled read is the baseline");
  const got = F.pickFlashes(st, [row(100, { side: "sell" }), ...hist], NOW, true);
  assert.deepEqual([...got], [["k100", "sell"]]);
  assert.equal(F.pickFlashes(st, [row(100, { side: "sell" }), ...hist], NOW, true).size, 0, "a row flashes once");
});

test("while the read is partial / syncing, a backfill is remembered and never flashes", () => {
  const st = F.newFlashState();
  assert.equal(F.pickFlashes(st, [row(1)], NOW, false).size, 0);
  assert.equal(F.pickFlashes(st, [row(2), row(1)], NOW, false).size, 0, "partial: still loading");
  assert.equal(F.pickFlashes(st, [row(3), row(2), row(1)], NOW, true).size, 0, "the first settled read is still the baseline");
  assert.equal(F.pickFlashes(st, [row(4), row(3)], NOW, false).size, 0, "a syncing read after ready animates nothing");
  assert.equal(F.pickFlashes(st, [row(5), row(4)], NOW, true).size, 1, "only the row after it");
});

test("old trades filling in later and a tx seen before (own row replaced by the indexed one) do not flash", () => {
  const st = F.newFlashState();
  F.pickFlashes(st, [row(1)], NOW, true);
  assert.equal(F.pickFlashes(st, [row(1), row(2, { time: NOW - 3600 })], NOW, true).size, 0, "an hour-old trade is history");
  assert.equal(F.pickFlashes(st, [row(9, { key: "indexed", txHash: "0x1" })], NOW, true).size, 0, "same tx, new row key");
});

test("burst cap: 20 landing at once animate the newest 5, the rest just appear", () => {
  const st = F.newFlashState();
  F.pickFlashes(st, [], NOW, true);
  const burst = Array.from({ length: 20 }, (_, i) => row(200 + i));
  const got = F.pickFlashes(st, burst, NOW, true);
  assert.equal(got.size, F.FLASH_CAP);
  assert.deepEqual([...got.keys()], ["k200", "k201", "k202", "k203", "k204"]);
});

test("big buys: $500+ or the top 10% of the visible tape; sells never 'big'", () => {
  const tape = Array.from({ length: 20 }, (_, i) => ({ valueUsd: i + 1 }));
  assert.equal(F.bigThreshold(tape), 19);
  assert.equal(F.bigThreshold([{ valueUsd: 0 }]), Infinity);
  assert.ok(F.isBigBuy({ side: "buy", valueUsd: 600 }, Infinity));
  assert.ok(F.isBigBuy({ side: "buy", valueUsd: 19 }, 19));
  assert.ok(!F.isBigBuy({ side: "sell", valueUsd: 9_000 }, 19));
  assert.ok(!F.isBigBuy({ side: "buy", valueUsd: 0 }, 0), "an unknown value is not big");
  const st = F.newFlashState();
  F.pickFlashes(st, [row(1)], NOW, true);
  assert.equal(F.pickFlashes(st, [row(2, { valueUsd: 800 }), row(1)], NOW, true).get("k2"), "big");
});

test("wiring: the tape, header, chart and CSS (transform / opacity only, reduced motion respected)", () => {
  const p = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(p, /pickFlashes\(flashSt\.current, tape\.map/);
  assert.match(p, /!partial && !syncing && sameToken\(d\.address, address\)/);
  assert.match(p, /tp-flash tp-flash-\$\{flash\.get\(rowKey\(t\)\)\}/);
  assert.match(p, /isMine\(t\) && "tp-mine"/);
  assert.match(p, /const isMine = \(t: TerminalTrade\) => ownTx\.has\(t\.txHash\.toLowerCase\(\)\)/);
  assert.match(p, /data-big-buy>Big buy</);
  assert.match(p, /<PriceChart marksDefault=\{!starknet\} slim pulse=\{chartPulse\}/);
  assert.match(p, /tp-tick tp-tick-up/);
  assert.match(p, /tp-bump/);
  assert.match(read("components/PriceChart.tsx"), /el\.classList\.add\("tp-ring"\)/);
  const css = read("app/globals.css");
  const block = css.slice(css.indexOf("@keyframes tp-glow"));
  for (const m of block.matchAll(/@keyframes [\w-]+ \{([^\n]*)\}/g)) assert.doesNotMatch(m[1], /\b(top|left|width|height|margin|padding|background|color)\s*:/, `keyframes animate transform/opacity only: ${m[0]}`);
  assert.match(block, /@media \(prefers-reduced-motion: reduce\) \{\n\s+tr\.tp-flash, tr\.tp-flash-big, \.tp-tick, \.tp-bump, \.tp-ring \{ animation: none; \}/);
});

// Owner 2026-12-09 ("trades needs to be designed better"): the 2026-12-07 full-row tint read as heavy stripes. Buys are
// still green and sells still red on every row, now from an edge bar, a pill and the USD figure instead of a tinted row
// (the whole design is pinned in scripts/terminal-tape-design.test.mjs).
test("tape rows marked by side: green buys, red sells from a 2px edge bar, a pill and the USD colour; kept under every filter", () => {
  const p = readFileSync(new URL("../app/(site)/terminal/[address]/page.tsx", import.meta.url), "utf8");
  const row = p.slice(p.indexOf("<tr key={rowKey(t)}"), p.indexOf("</tr>", p.indexOf("<tr key={rowKey(t)}")));
  assert.match(row, /t\.side === "buy" \? "tp-buy" : "tp-sell", isBigTrade\(t\.valueUsd\) && "tp-big"/);
  assert.match(row, /"relative py-2\.5 text-end", t\.side === "buy" \? "text-up" : "text-down", isBigTrade\(t\.valueUsd\) \? "font-bold" : "font-medium"/, "the USD value coloured by side, bold when big");
  assert.match(row, /t\.side === "buy" \? "bg-up\/\[0\.14\] text-up" : "bg-down\/\[0\.14\] text-down"/, "the Buy / Sell pill coloured by side");
  assert.equal((row.match(/t\.side === "buy" \? "text-up" : "text-down"/g) || []).length, 1, "one coloured figure per row (USD); the token amount is neutral");
  // one filter, applied once, feeds the rows: the same row markup under All / Buys / Sells / Mine
  assert.match(p, /const rows = tape\.filter\(\(t\) => tapeFilter === "all" \|\| \(tapeFilter === "mine" \? isMine\(t\) : t\.side === tapeFilter\)\);/);
  assert.match(p, /\{tapeShown\.rows\.map\(\(t\) => \(\n\s+<tr key=\{rowKey\(t\)\}/, "the same row (and side marks) under Buys / Sells / Mine");
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /table\[data-tape-table\] tr\.tp-buy > td \{ @apply bg-up\/\[0\.07\]; \}/, "each trade a pill washed in its side's colour (owner 2026-12-09)");
  assert.match(css, /tr\.tp-buy > td:first-child::before, tr\.tp-sell > td:first-child::before \{ content: ""; position: absolute; inset-inline-start: 0; top: 6px; bottom: 6px; width: 2px; /);
  assert.match(css, /tr\.tp-buy > td:first-child::before \{ @apply bg-up; \}/);
  assert.match(css, /tr\.tp-sell > td:first-child::before \{ @apply bg-down; \}/);
  assert.match(css, /tr\.tp-flash-buy > td::after \{ @apply bg-up\/30; \}/);
  assert.match(css, /tr\.tp-flash-sell > td::after \{ @apply bg-down\/30; \}/);
  // the arrival flash (30%) stays the strongest colour on a row: the pill is 14% (a live big buy's 25%), the size bar 9%
  const tints = [...row.matchAll(/bg-(?:up|down)\/(?:\[0\.(\d+)\]|(\d+))/g)].map((m) => (m[1] ? Number(`0.${m[1]}`) : Number(m[2]) / 100));
  assert.ok(tints.length >= 5 && Math.max(...tints) < 0.3, `resting tints ${tints} stay under the flash`);
});

test("breathing room (owner 2026-12-07 'things look really tight'): ~40px tape rows, 16-24px panel gaps", () => {
  const p = readFileSync(new URL("../app/(site)/terminal/[address]/page.tsx", import.meta.url), "utf8");
  assert.match(p, /<table className="w-full table-fixed whitespace-nowrap text-xs leading-5" data-tape-table>/, "20px line + py-2.5 = 40px rows");
  const row = p.slice(p.indexOf("<tr key={rowKey(t)}"), p.indexOf("</tr>", p.indexOf("<tr key={rowKey(t)}")));
  const tds = row.match(/<td className=(?:\{clsx\()?"[^"]*"/g) || [];
  assert.equal(tds.length, 7, "Time, Type, USD, amount, Price, Maker, Tx");
  for (const td of tds) assert.match(td, /[" ]py-2\.5[" ]/, `every cell keeps the 10px padding: ${td}`);
  // nothing inside a row is taller than its 20px line: the pills are 20px, the two links reach 40px without growing the row
  assert.equal((row.match(/"flex h-5 /g) || []).length, 2, "both pills are 20px tall");
  assert.match(row, /className="-my-2\.5 inline-grid h-10 /, "the tx link is 40px tall inside the row's own padding");
  assert.match(p, /gap-4 lg:grid-cols-3 lg:gap-6/);
  assert.match(p, /<div className="min-w-0 space-y-4 lg:space-y-6">/);
});
