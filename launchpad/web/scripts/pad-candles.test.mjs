// The token chart from the house candles (lib/client/chartData.ts usePadCandles + PriceChart's asOf): server candles
// hold every trade before asOf, the page merges only its trades at or after it. No trade is counted twice, none lost.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { appendTail, mergeTrades, tradesToCandles } = await import("../lib/chartTrades.ts");

const T = (time, price, value) => ({ time, side: "buy", price, value, valueUsd: value, tokenAmount: 1, trader: "0x1", txHash: `0x${time}` });

test("asOf boundary: server candles (time < asOf) + tail trades (time >= asOf) = the whole tape, once", () => {
  const tf = 300, asOf = 10_000;
  const trades = [T(9_400, 1, 5), T(9_700, 1.2, 7), T(9_999, 1.1, 2), T(10_000, 1.3, 4), T(10_250, 1.25, 9)];
  const server = tradesToCandles(trades.filter((t) => t.time < asOf), tf);
  const tail = trades.filter((t) => t.time >= asOf);
  const merged = appendTail(server, tail, tf);
  const all = tradesToCandles(trades, tf);
  const vol = (c) => c.reduce((s, x) => s + x.volume, 0);
  assert.equal(vol(merged), vol(all), "volume equals the full tape");
  assert.equal(vol(merged), 27);
  // the bucket that straddles asOf (9,900-10,199) carries both sides, once
  const b = merged.find((c) => c.time === 9_900);
  assert.equal(b.volume, 2 + 4);
  assert.equal(b.low, 1.1, "the low before asOf survives");
  assert.equal(b.open, all.find((c) => c.time === 9_900).open);
  assert.equal(b.close, 1.3);
  assert.deepEqual(merged, all, "identical to building every candle from the whole tape");
  assert.equal(merged.at(-1).close, 1.25);
  // the indexer merge REPLACES a bucket with its trades: on exact candles it would drop the pre-asOf part
  assert.notEqual(mergeTrades(server, tail, tf).find((c) => c.time === 9_900).volume, 6);
});

test("paging back prepends older pages without duplicate times; a poll keeps them", async () => {
  const { filePadCandles } = await import("../lib/client/chartData.ts");
  const c = (t) => ({ time: t, open: 1, high: 1, low: 1, close: 1, volume: 1 });
  const newest = [c(300), c(600), c(900)];
  const older = [c(0), c(300)];
  assert.deepEqual(filePadCandles(newest, older, true).map((x) => x.time), [0, 300, 600, 900]);
  assert.deepEqual(filePadCandles(undefined, newest, false).map((x) => x.time), [300, 600, 900]);
});

test("wiring: TokenChart feeds the house candles with asOf/more/onOlder; PriceChart merges only the tail", () => {
  const tc = readFileSync(new URL("../components/TokenChart.tsx", import.meta.url), "utf8");
  assert.ok(tc.includes("usePadCandles(padCandles?.chain") && tc.includes("asOf: pad.asOf, more: pad.more, onOlder: pad.onOlder"));
  assert.ok(tc.includes('pad.initial !== "tick"'), "a history too short for candles stays on the trades");
  const pc = readFileSync(new URL("../components/PriceChart.tsx", import.meta.url), "utf8");
  assert.ok(pc.includes("const tail = cut > 0 ? fills.filter((t) => t.time >= cut) : fills;") && pc.includes("cut > 0 ? appendTail(extForTf, tail, tfSec) : mergeTrades(extForTf, tail, tfSec)"));
  const cd = readFileSync(new URL("../lib/client/chartData.ts", import.meta.url), "utf8");
  assert.ok(cd.includes("open: c.open * k") && cd.includes("volume: (c.volume || 0) * k"), "same unit as fromPadTrades");
});

test("seeded first paint: the hook opens on the seeded initial timeframe, falls back to 1h, never reads a client cache first", () => {
  const cd = readFileSync(new URL("../lib/client/chartData.ts", import.meta.url), "utf8");
  assert.ok(cd.includes('const seed1h = usePollSeed<PadCandleAnswer>(key ? base("1h") : null);'));
  assert.ok(cd.includes('const startTf: OhlcvTf = seedTf && (seedTf === "1h" || seededInitial) ? seedTf : "1h";'), "the initial tf only when its page is seeded too");
  assert.ok(cd.includes("const first = startTf === \"1h\" ? seed1h : seededInitial;"), "state starts from the seed (no empty first render)");
  const poll = readFileSync(new URL("../lib/client/poll.ts", import.meta.url), "utf8");
  assert.ok(poll.includes("export function usePollSeed<T>(url: string | null): T | undefined {"));
});

test("the Trades tab counts the whole history (the tape now carries only the last 24 h, never under 200)", () => {
  const page = readFileSync(new URL("../app/(site)/token/[address]/TokenPageClient.tsx", import.meta.url), "utf8");
  assert.ok(page.includes("const tradesTotal = Math.max(trq.data?.total ?? 0, newest.length);"));
  assert.ok(page.includes('Trades {tradesTotal > 0 && <span className="tab-count">{fmtCompact(tradesTotal)}</span>}'));
});
