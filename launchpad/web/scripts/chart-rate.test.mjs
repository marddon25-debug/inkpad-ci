// The chart's quote rate (lib/chartRate): a live ETH / SOL / SUI price must not rescale every past
// candle on each poll (the market-cap chart "moved" while nothing traded).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const { chartRate } = await import("../lib/chartRate.ts");

test("small moves keep the held rate; a real move is taken in one step", () => {
  let r = chartRate(0, 3000);
  assert.equal(r, 3000);
  for (const live of [3001.5, 2998.2, 3012, 2985]) { r = chartRate(r, live); assert.equal(r, 3000); }
  r = chartRate(r, 3060);
  assert.equal(r, 3060);
});

test("an unread or broken live rate keeps the held one", () => {
  assert.equal(chartRate(3000, 0), 3000);
  assert.equal(chartRate(3000, NaN), 3000);
  assert.equal(chartRate(0, 0), 0);
});

test("token pages chart at the held rate, and the flat baseline is built once per price", () => {
  const page = readFileSync(new URL("../app/(site)/token/[address]/TokenPageClient.tsx", import.meta.url), "utf8");
  assert.match(page, /fromPadTrades\(tradesAsc, chartUsd \? chartQUsd : 1, chartQUsd\)/);
  assert.match(page, /usd: chartQUsd \}/);
  const tc = readFileSync(new URL("../components/TokenChart.tsx", import.meta.url), "utf8");
  assert.match(tc, /useMemo\(\(\) => baseline\(flatAt\), \[flatAt\]\)/);
});

test("market-cap axis labels keep enough digits to differ (a flat chart printed $4.48K on every line)", async () => {
  // the formatter moved to lib/chartFormat.ts (2026-12-07, one formatter for every chart label, no "e-" notation)
  assert.match(readFileSync(new URL("../lib/chartFormat.ts", import.meta.url), "utf8"), /compactSig\(p, Math\.min\(5, Math\.max\(3, v\.digits\)\)\)/);
  const { compactSig } = await import("../lib/chartFormat.ts");
  assert.equal(compactSig(4481.2, 4), "4.481K");
  assert.equal(compactSig(4484.9, 4), "4.485K");
  assert.equal(compactSig(8000, 3), "8K");
  assert.equal(compactSig(1_250_000, 3), "1.25M");
});
