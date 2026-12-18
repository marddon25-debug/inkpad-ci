// The chart's no-JS first paint (components/ChartBoot.tsx): the seeded candles as an SVG in PriceChart's own box,
// colours and framing. If PriceChart's look changes, this fails, so the swap stays a repaint and never a jump.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const B = await import("../lib/chartBoot.ts");
const pc = readFileSync(new URL("../components/PriceChart.tsx", import.meta.url), "utf8");

test("the placeholder's look is PriceChart's: colours, margins, volume pane, framing, min span, box", () => {
  assert.ok(pc.includes(`const UP = "${B.BOOT_UP}";`) && pc.includes(`const DOWN = "${B.BOOT_DOWN}";`));
  assert.ok(pc.includes(`scaleMargins: { top: ${B.BOOT.top}, bottom: ${B.BOOT.bottom} }`));
  assert.ok(pc.includes(`scaleMargins: { top: ${B.BOOT.volTop}, bottom: 0 }`));
  assert.ok(pc.includes(`if (list.length > ${B.BOOT.fitBelow}) ts?.setVisibleLogicalRange({ from: list.length - ${B.BOOT.recent}, to: list.length + ${B.BOOT.offset} });`));
  assert.ok(pc.includes(`const MIN_SPAN = ${B.BOOT.minSpan};`));
  assert.ok(pc.includes('"flex h-[400px] flex-col sm:h-[500px]"'), "the default box (the terminal's slim chart is taller and has no boot placeholder)");
  const boot = readFileSync(new URL("../components/ChartBoot.tsx", import.meta.url), "utf8") + readFileSync(new URL("../lib/chartBoot.ts", import.meta.url), "utf8");
  assert.ok(boot.includes('className="flex h-[400px] flex-col sm:h-[500px]"') && boot.includes("rounded-xl border border-line bg-panel2/40"));
  assert.ok(!/from "[^"]*(PriceChart|lightweight-charts|client\/chartData)"/.test(boot), "no chart library or heavy module on the page chunk");
});

test("framing: a long history opens on the newest 120 bars + 3 offset, a short one fits; gaps drawn flat; min span", () => {
  const c = (t, p, v = 1) => ({ time: t, open: p, high: p * 1.01, low: p * 0.99, close: p, volume: v });
  const long = Array.from({ length: 400 }, (_, i) => c(i * 60, 1 + i / 1000));
  const f = B.bootFrame(long, 60, 2, 399 * 60);
  assert.equal(f.bars.length, 120);
  assert.equal(f.slots, 123);
  assert.equal(f.bars.at(-1).close, (1 + 399 / 1000) * 2, "scaled to the chart's unit");
  const short = [c(0, 1), c(180, 1.1)];
  const g = B.bootFrame(short, 60, 1, 180);
  assert.equal(g.bars.length, 4, "the empty buckets between are flat candles, like the live chart");
  assert.equal(g.slots, 4);
  const flat = B.bootFrame([c(0, 100, 0), c(60, 100, 0)], 60, 1, 60);
  assert.ok(flat.hi - flat.lo >= 100 * 0.1 - 1e-9, "a flat history still gets a 10 % axis");
});

test("which candles: the seeded initial timeframe when its page is there, else 1h; nothing for a tick-only history", () => {
  const p = (n, initial) => ({ candles: Array.from({ length: n }, (_, i) => ({ time: i * 3600, open: 1, high: 1, low: 1, close: 1, volume: 0 })), asOf: 100, initial });
  assert.equal(B.bootCandles(p(5, "1h"), undefined)?.tf, "1h");
  assert.equal(B.bootCandles(p(5, "5m"), p(9, "5m"))?.tf, "5m");
  assert.equal(B.bootCandles(p(5, "5m"), undefined)?.tf, "1h", "the initial page missed the seed: 1h, as the hook does");
  assert.equal(B.bootCandles(p(5, "tick"), undefined), null);
  assert.equal(B.bootCandles(undefined, undefined), null);
});

test("wiring: TokenChart's and PriceChart's loading are the placeholder; the page provides its unit", () => {
  const page = readFileSync(new URL("../app/(site)/token/[address]/TokenPageClient.tsx", import.meta.url), "utf8");
  assert.ok(page.includes('{ ssr: false, loading: () => <ChartBootPlaceholder /> }') && page.includes("<ChartBootProvider value={{ chain, token: token.address, k: chartUsd ? chartQUsd : 1, usd: chartUsd"));
  const tc = readFileSync(new URL("../components/TokenChart.tsx", import.meta.url), "utf8");
  assert.ok(tc.includes('{ ssr: false, loading: () => <ChartBootPlaceholder /> }'));
});

test("axis labels read like the live chart's round ticks", () => {
  assert.equal(B.bootLabel(160000, true), "$160K");
  assert.equal(B.bootLabel(1500000, true), "$1.5M");
  assert.equal(B.bootLabel(25, true), "$25");
  assert.equal(B.bootLabel(0.00012, false), "0.00012");
  const t = B.bootTicks(0, 160000);
  assert.ok(t.length >= 6 && t.length <= 10 && t.every((x) => x % 10000 === 0));
});

test("the toolbar row reserves the live toolbar's height, one row deeper on a phone when the USD / quote toggle shows", () => {
  const boot = readFileSync(new URL("../components/ChartBoot.tsx", import.meta.url), "utf8");
  assert.ok(boot.includes('v?.quote ? "max-sm:h-[105px] max-sm:[@media(pointer:coarse)]:h-[130px]" : "max-sm:h-[68px] max-sm:[@media(pointer:coarse)]:h-[90px]"'));
  const page = readFileSync(new URL("../app/(site)/token/[address]/TokenPageClient.tsx", import.meta.url), "utf8");
  assert.ok(page.includes("quote: !!(chartUsd && token.quoteSymbol && !mirrorByAddress(token.quote))"), "the same condition as TokenChart's quote prop");
});
