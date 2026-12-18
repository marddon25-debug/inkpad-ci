// Terminal chart fixes (owner 2026-12-07: "fix also charts on terminals ... prices on charts, it shows sometimes numbers
// with e-"): one bad print never scales the chart (lib/chartOutliers.ts) and no chart label is in exponent notation
// (lib/chartFormat.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const O = await import("../lib/chartOutliers.ts");
const F = await import("../lib/chartFormat.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("no 'e' notation: prices 1e-12 .. 1e9 through every chart label mode", () => {
  const modes = [];
  for (const usd of [true, false]) for (const mcap of [true, false]) for (const sym of ["", "STRK"]) for (const digits of [3, 4, 6, 8]) modes.push({ usd, mcap, sym, digits });
  let n = 0;
  for (let e = -12; e <= 9; e += 0.25) {
    for (const k of [1, 1.7, 3.76, 9.99]) {
      const p = k * 10 ** e;
      for (const v of modes) {
        const s = F.axisLabel(p, v);
        assert.doesNotMatch(s, /e/i, `${p} -> ${s} (${JSON.stringify(v)})`);
        n++;
      }
      for (const sig of [3, 4, 5]) assert.doesNotMatch(F.compactSig(p, sig), /e/i, `compactSig ${p}`);
      assert.doesNotMatch(F.fmtSig(p, 4, true), /e/i);
    }
  }
  assert.ok(n > 10_000);
  // the forms the header uses
  assert.equal(F.axisLabel(3.76e-5, { usd: true, mcap: false, sym: "", digits: 3 }), "$0.0₄376");
  assert.equal(F.axisLabel(17_300, { usd: true, mcap: true, sym: "", digits: 3 }), "$17.3K");
  assert.equal(F.axisLabel(1_200_000, { usd: true, mcap: true, sym: "", digits: 3 }), "$1.2M");
  assert.equal(F.axisLabel(2.3e-10, { usd: true, mcap: true, sym: "", digits: 3 }), "$0", "a tick next to 0 is 0, not $2.3e-10");
  assert.equal(F.axisLabel(4_481, { usd: true, mcap: true, sym: "STRK", digits: 4 }), "4.481K STRK");
});

test("a pool's price after a swap counts only within 4x of the fill (a thin range ends thousands of times away)", () => {
  assert.equal(O.afterOrFill(1e-5, 1.05e-5), 1.05e-5);
  assert.equal(O.afterOrFill(1e-5, 3e-2), 1e-5, "3000x off: the fill price");
  assert.equal(O.afterOrFill(1e-5, 1e-9), 1e-5);
  assert.equal(O.afterOrFill(1e-5, undefined), 1e-5);
  assert.equal(O.afterOrFill(1e-5, 0), 1e-5);
});

test("outlier flags: >20x off the neighbourhood median; too few neighbours never flags", () => {
  const ps = Array.from({ length: 30 }, (_, i) => 1e-5 * (1 + (i % 3) * 0.05));
  ps[12] = 3e-2;
  ps[20] = 1e-9;
  const f = O.outlierFlags(ps);
  assert.deepEqual(f.map((x, i) => (x ? i : -1)).filter((i) => i >= 0), [12, 20]);
  assert.deepEqual(O.outlierFlags([1, 1000, 1]), [false, false, false]);
  const pump = Array.from({ length: 30 }, (_, i) => (i < 15 ? 1 : 30)); // a real 30x move: the fills after it agree
  assert.equal(O.outlierFlags(pump).filter(Boolean).length, 0, "a real move is not an outlier");
});

test("candles: the $55M spike over a $17K chart is clipped; times, length and continuity kept", () => {
  const cs = Array.from({ length: 40 }, (_, i) => ({ time: i * 900, open: 17_000, high: 17_400, low: 16_800, close: 17_100 + (i % 2) * 50, volume: 10 }));
  cs[20] = { ...cs[20], high: 55_000_000 }; // green wick
  cs[21] = { ...cs[21], low: 5 }; // red wick down
  cs[25] = { ...cs[25], open: 17_100, high: 60_000_000, low: 17_000, close: 55_000_000 }; // a whole bad candle
  const out = O.clampOutlierCandles(cs);
  assert.equal(out.length, cs.length);
  assert.deepEqual(out.map((c) => c.time), cs.map((c) => c.time));
  const hi = Math.max(...out.map((c) => c.high)), lo = Math.min(...out.map((c) => c.low));
  assert.ok(hi < 20_000 && lo > 15_000, `axis stays near the market (${lo}..${hi})`);
  assert.equal(out[26].open, out[25].close, "every candle opens at the previous close");
  assert.equal(cs[20].high, 55_000_000, "the input is not changed");
  const clean = cs.slice(0, 10);
  assert.equal(O.clampOutlierCandles(clean), clean, "a clean series comes back as is (no repaint)");
});

test("wiring: server candles, fills, the terminal and PriceChart use the guards and the one formatter", () => {
  assert.match(read("app/api/starknet/chart/route.ts"), /clampOutlierCandles\(await starknetCandles\(token, tf\)\)/);
  assert.match(read("lib/server/starknet/market.ts"), /const after = after0 > 0 && afterOrFill\(px \* usd, after0\) === after0 \? after0 : 0;/);
  assert.match(read("lib/chartAdapters.ts"), /price: afterOrFill\(t\.priceUsd, t\.priceAfterUsd\)/);
  assert.match(read("lib/starknet/chartMerge.ts"), /r >= 1 \/ AFTER_BAND && r <= AFTER_BAND/);
  const pc = read("components/PriceChart.tsx");
  assert.match(pc, /import \{ axisLabel, compactSig, sigFor \} from "@\/lib\/chartFormat";/);
  assert.doesNotMatch(pc, /^function fmtSig|^function axisLabel/m, "one formatter, not a copy");
  assert.match(pc, /let list = clampOutlierCandles\(bars\);/);
  assert.match(pc, /priceScale\("right"\)\.applyOptions\(\{ autoScale: true \}\)/, "MC / price / unit / timeframe switch re-fits the axis");
  assert.doesNotMatch(pc, /candles \(\$\{n\}\)/, "no '15m candles (169)' labels");
  const p = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(p, /\.filter\(\(t\) => !outliers\.has\(tradeKey\(t\)\)\)/, "outliers stay off the chart");
  assert.match(p, /rowOut\(t\) && "opacity-40"/, "and stay in the tape, dimmed (a merged row: when every leg is)");
});

test("candles: a real 30x move is kept (the candles after it agree), only lone prints go", () => {
  const cs = Array.from({ length: 30 }, (_, i) => { const p = i < 15 ? 1 : 30; return { time: i, open: p, high: p, low: p, close: p, volume: 1 }; });
  cs[15] = { ...cs[15], open: 1 };
  const out = O.clampOutlierCandles(cs);
  assert.equal(out[15].close, 30);
  assert.equal(out[29].close, 30);
});
