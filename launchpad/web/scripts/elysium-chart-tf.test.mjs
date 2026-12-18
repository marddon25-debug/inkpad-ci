// 2026-11-11, owner: "charts in timeframes are not working perfectly". Measured on Boxa, Volta UNIPAD, a brand-new token
// and token A (2 trades, Nov 3) before the fix:
// - 1d: not in the panel's timeframes and not served by elyspad-api, so the chart built it from the ~200 trades of the
//   tape: ONE bar for Boxa's 352 hours.
// - Continuity: only traded buckets came back (UNIPAD 1m: 78 hidden gaps in 118 bars); a live trade after a quiet spell
//   sat right next to the old candle.
// - Weight: the whole history re-read every 20 s (Boxa 5m 463 KB, 1m 1.27 MB).
// - Volume bars: a zero-fee round trip bought and sold back in one transaction counted both legs.
// - A quiet token opened at 5m on a flat line, its trades 2,000 buckets back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { foldLive } from "../lib/elysium/tape.ts";
import { candlesPath, CHART_TF_SEC, initialChartTf, spliceTail } from "../lib/elysium/chartPages.ts";

const bar = (time, close, volume = 0) => ({ time, open: close, high: close, low: close, close, volume });
const tr = (time, side, hype, price, o = {}) => ({ time, side, priceBase: price, baseAmount: hype, tokenAmount: 1, trader: "", txHash: o.tx ?? `0x${time}${side}`, block: o.block ?? time, logIndex: o.li ?? 0, pool: o.pool ?? "main" });

test("the live fold draws every bucket between the last candle and a new trade, flat at the last close", () => {
  const cs = [bar(600, 1, 2), { time: 660, open: 1, high: 1.1, low: 1, close: 1.1, volume: 1 }];
  const out = foldLive(cs, 60, [tr(905, "buy", 1, 1.3)], 1, { upto: 0, pool: "main" });
  assert.deepEqual(out.map((c) => c.time), [600, 660, 720, 780, 840, 900]);
  for (let i = 1; i < out.length; i++) assert.equal(out[i].open, out[i - 1].close, `open = previous close at ${out[i].time}`);
  assert.deepEqual(out.slice(2, 5).map((c) => [c.open, c.close, c.volume]), [[1.1, 1.1, 0], [1.1, 1.1, 0], [1.1, 1.1, 0]]);
  assert.deepEqual([out[5].open, out[5].high, out[5].close, out[5].volume], [1.1, 1.3, 1.3, 1]);
  // a tab left open for days at 1m: no 100k-bar series (the next candle read fills it)
  assert.ok(foldLive(cs, 60, [tr(660 + 60 * 10_000, "buy", 1, 1.2)], 1).length < 10);
});

test("the live fold counts one transaction's net HYPE per pool (a round trip in one tx adds ~nothing)", () => {
  const cs = [bar(600, 1)];
  const legs = [tr(610, "buy", 1_500_000, 1.01, { tx: "0xaa", li: 1 }), tr(610, "sell", 1_499_999.5, 1, { tx: "0xaa", li: 2 }), tr(612, "buy", 0.02, 1, { tx: "0xbb" })];
  const out = foldLive(cs, 60, legs, 2, { pool: "main" });
  assert.equal(+out[0].volume.toFixed(6), (0.5 + 0.02) * 2, "0.5 net + 0.02, in USD at 2 per HYPE");
  // two pools in one tx: each pool's own net
  const two = foldLive(cs, 60, [tr(610, "buy", 3, 1, { tx: "0xc", pool: "main" }), tr(610, "buy", 4, 1, { tx: "0xc", pool: "side", li: 1 })], 1, { pool: "main" });
  assert.equal(two[0].volume, 7);
});

test("the opening timeframe follows the token's activity", () => {
  const now = 1_794_400_000;
  const busy = Array.from({ length: 200 }, (_, i) => now - i * 6); // BOXA: a trade every few seconds
  assert.equal(initialChartTf(busy, now - 15 * 86400, now), "5m", "Boxa: 5m (not 1m: it is weeks old)");
  assert.equal(initialChartTf([now - 30, now - 90, now - 100], now - 120, now), "1m", "launched 2 minutes ago");
  assert.equal(initialChartTf([1_793_752_000, 1_793_740_000], 1_793_735_000, 1_794_400_000), "4h", "token A: 2 trades, 8 days ago");
  const unipad = Array.from({ length: 118 }, (_, i) => now - 54_000 - i * 1_500); // 118 minutes over ~2 days, last 15 h ago
  assert.equal(initialChartTf(unipad, now - 3 * 86400, now), "15m", "its 30 newest trades in the opening 30 h");
  assert.equal(initialChartTf([], null, now), "5m", "nothing known yet: 5m");
  assert.equal(initialChartTf([now - 200 * 86400], now - 200 * 86400, now), "1d");
});

test("a refreshed tail replaces the page's newest buckets and keeps the rest", () => {
  const page = [bar(0, 1), bar(60, 2), bar(120, 3), bar(180, 4)];
  assert.deepEqual(spliceTail(page, [bar(120, 3.5), bar(180, 4.5), bar(240, 5)]).map((c) => [c.time, c.close]), [[0, 1], [60, 2], [120, 3.5], [180, 4.5], [240, 5]]);
  assert.equal(spliceTail(page, []), page);
  assert.deepEqual(spliceTail([], [bar(60, 1)]).map((c) => c.time), [60]);
});

test("wiring: 1m to 1d, a page per timeframe once, a short tail a minute, older pages on scroll, stats-only token polls", () => {
  const src = readFileSync(new URL("../components/elysium/ElysiumMarket.tsx", import.meta.url), "utf8");
  assert.equal(CHART_TF_SEC["1d"], 86400, "1d is a timeframe");
  assert.ok(src.includes("const CHART_TF: Partial<Record<ChartTf, number>> = CHART_TF_SEC;"));
  assert.ok(src.includes("market<Page>(candlesPath(address, tf))"), "the first page");
  assert.ok(src.includes("candlesPath(address, tf, { before: have[0].time })"), "older pages");
  assert.ok(src.includes("}, 60_000);") && !src.includes('loadTf("5m"), 20000'), "no 20 s whole-history poll");
  assert.ok(src.includes('`token/${address}${tape ? "" : "?trades=0"}`') && src.includes("load(++n % 6 === 0)"), "the numbers every 10 s, the tape once a minute");
  assert.ok(src.includes("folded: true, more: ohlcvMore, onOlder: loadOlder"));
  assert.ok(src.includes("live={chartLive}"), "the chart's clock candle and live price");
  assert.ok(src.includes('const CreatorFeesCard = dynamic(() => import("@/components/elysium/CreatorFeesCard")'), "off the first paint");
});

test("page budget: one read per path in flight, the featured row quiet while a token is open, heavy cards on idle", async () => {
  const m = readFileSync(new URL("../lib/elysium/market.ts", import.meta.url), "utf8");
  assert.ok(m.includes("const had = inflight.get(path);") && m.includes(".finally(() => inflight.delete(path))"));
  const src = readFileSync(new URL("../components/elysium/ElysiumMarket.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("if (tokenOpen) return null;") && src.includes("}, 30_000); // a featured card"));
  assert.ok(src.includes("{idle && <CreatorFeesCard t={t} />}") && src.includes("{idle && allTape.length > 0 && <BiggestTrades"));
  assert.ok(!src.includes('import { BiggestTrades } from "@/components/trades/BiggestTrades"'), "a chunk of its own");
});

test("the shared chart: folded candles are not merged again (markers only), and paging back keeps the view still", () => {
  const src = readFileSync(new URL("../components/PriceChart.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("ohlcv?.folded ? sanitize(alignCandles(extForTf, tfSec)) : sanitize(cut > 0 ? appendTail(extForTf, tail, tfSec) : mergeTrades(extForTf, tail, tfSec))"));
  assert.ok(src.includes("ts.subscribeVisibleLogicalRangeChange(near)") && src.includes("if (r && r.from < 20 && Date.now() > olderQuiet.current) olderRef.current();"));
  assert.ok(src.includes("olderQuiet.current = Date.now() + 800;"), "a timeframe switch's own setData never asks for an older page");
  assert.ok(src.includes("const shift = front + (atLatest && added - front > 0 ? added - front : 0);"), "prepended bars shift the restored range");
});

test("server-rendered panel: header and tiles from `initial`, chart/tape/trade column after hydration; one URL for the seed", () => {
  assert.equal(candlesPath("0xA3C1d6a8648df3978a38ce1478fbc284c75d95d7", "5m"), "candles/0xa3c1d6a8648df3978a38ce1478fbc284c75d95d7?tf=300&limit=1500");
  assert.equal(candlesPath("0xabc", "1d", { before: 1794000000 }), "candles/0xabc?tf=86400&limit=1500&before=1794000000");
  const src = readFileSync(new URL("../components/elysium/ElysiumMarket.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("{!mounted ? <TokenPanelSkeleton /> : ("), "the grid mounts after hydration");
  assert.ok(src.includes("const [mounted, setMounted] = useState(false);") && src.includes("useEffect(() => setMounted(true), []);"));
  assert.ok(src.includes("initialCandles?.tf ?? (initial ?"), "the seeded page names the opening timeframe");
  assert.ok(src.includes("(seed ? Promise.resolve(seed) : market<Page>(candlesPath(address, tf)))"), "the seed instead of a read");
  assert.ok(src.includes("else if (initialAt && Date.now() - initialAt > 5_000) load(false);"), "a stale server read is revalidated at once");
  // A seed with the newest 50 trades only (the HTML stays light) reads the 200-trade tape once, right after hydration.
  assert.ok(src.includes("else if (initial.recentPartial) load(true);"), "a partial seed tape is completed after hydration");
  assert.ok(src.indexOf("else if (initial.recentPartial) load(true);") < src.indexOf("else if (initialAt && Date.now()"), "before the stats-only revalidation");
  // The Volume tile's buy/sell counts: two fixed lines below lg (one line wrapped in the fallback font and fit in DM Sans
  // at 360 px, so the tiles shrank 21 px when the font landed and moved the chart: CLS 0.052), one line from lg.
  const vol = src.slice(src.indexOf('["Volume 24h"'), src.indexOf('["Change 1h"'));
  assert.equal((vol.match(/className="block whitespace-nowrap lg:inline"/g) || []).length, 2, "buys and sells each on a fixed line below lg");
  assert.ok(vol.includes('<span className="hidden lg:inline"> · </span>'), "the separator only where they share a line");
});
