// Discover redesign (2026-12-06): featured strip + four ranked panels with "See all" above the full table.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { viewRows } = await import("../lib/starknet/boardRows.ts");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ui = read("components/starknet/DiscoverSections.tsx");
const board = read("components/starknet/TerminalBoard.tsx");
const NONE = { q: "", minLiq: 0, minVol: 0, maxAgeH: 0, hideNoLiq: false };
const now = Date.now();
const row = (token, o = {}) => ({ token, symbol: token, name: token, quoteSymbol: "STRK", source: "launchy", priceUsd: 1, ch5m: null, ch1h: null, ch6h: null, ch24h: null, volUsd: null, liqUsd: null, mcapUsd: null, txns: null, holders: null, createdAt: now - 86_400_000, lastTradeAt: null, ...o });

test("four panels in order, each with See all into the matching table tab", () => {
  const order = [...ui.matchAll(/k: "(\w+)", title: "([^"]+)"/g)].map((m) => `${m[1]}:${m[2]}`);
  // TEK & Soon (holder-gated, its own component) took New launches' place, second (2026-12-07)
  assert.deepEqual(order, ["trending:Trending now", "gainers:Top gainers", "starkpad:STARKPad launches"]);
  assert.match(ui, /\{pi === 1 && <TekSoonPanel \/>\}/);
  assert.doesNotMatch(ui, /title: "New launches"/);
  assert.match(ui, /onClick=\{\(\) => onSeeAll\(p\.k\)\}/);
  assert.match(board, /const seeAll = \(k: BoardTab\) => \{\n    setTab\(k\); setSort\(null\); setQ\(""\);/);
  assert.match(board, /getElementById\("sn-all"\)\?\.scrollIntoView/);
  assert.match(board, /\{!q && s\.view === "table" && <DiscoverSections/); // a search shows the table only
});

test("panels rank by the same rules as the table; STARKPad launches by market cap, unknown last; featured not repeated", () => {
  assert.match(ui, /const pool = rows\.filter\(\(r\) => r\.source !== "featured"\)/);
  assert.match(ui, /starkpad: "mcap"/);
  const rows = [row("a", { source: "starkpad", mcapUsd: null }), row("b", { source: "starkpad", mcapUsd: 5000 }), row("c", { source: "starkpad", mcapUsd: 900 }), row("d")];
  assert.deepEqual(viewRows(rows, "starkpad", NONE, "mcap", true).map((r) => r.token), ["b", "c", "a"]);
  const g = [row("x", { ch24h: 12 }), row("y", { ch24h: -4 }), row("z", { ch24h: 300 })];
  assert.deepEqual(viewRows(g, "gainers", NONE, "ch24h", true).map((r) => r.token), ["z", "x"]); // only tokens that are up
});

test("phone: panels swipe one at a time, flush with the featured card; nothing clipped", () => {
  assert.match(ui, /snap-x snap-mandatory scroll-px-4/);
  assert.match(ui, /md:grid md:grid-cols-2/);
  assert.match(ui, /<bdi dir="ltr" className="truncate">\$\{r\.symbol\}<\/bdi><span className="shrink-0 rounded-full/); // pill never runs into Buy
  // Arabic / Persian: "$SYM" and "+12.3%" stay left-to-right; the See all arrow points the reading way
  assert.match(ui, /<bdi dir="ltr">\$\{r\.symbol\}<\/bdi>/);
  assert.match(ui, /return <span dir="ltr" className=\{clsx\(v >= 0\.05/);
  assert.match(ui, /className="inline-block rtl:rotate-180">→/);
  assert.match(board, /<TokenSearch [^>]*className="w-full min-w-0 sm:w-auto/); // search full width on phones (the any-coin search box, 2026-12-07)
});

test("unknown numbers read '-', and no Launchy wording on the featured strip", () => {
  assert.match(ui, /const usd = \(n: number \| null\) => \(n === null \? "-" : fmtUsdCompact\(n\)\)/);
  const strip = ui.slice(ui.indexOf("function FeaturedStrip"));
  assert.doesNotMatch(strip, /launchy/i);
});

// Trending, owner 2026-12-06: STARKPad launches with real recent activity pinned in a labelled group; organic top 3 gold.
const { trendingSplit, boardRows } = await import("../lib/starknet/boardRows.ts");
test("trending: $STARKPAD then STARKPerps pinned as Featured (owner 2026-12-12), each also keeping its organic place; other STARKPad launches stay organic", () => {
  const sec = Math.floor(now / 1000);
  const SP = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
  const rows = [
    row("0x1", { source: "starkpad", lastTradeAt: sec - 600, txns: 40, volUsd: 900 }), // NED-like: active, not pinned
    row(SP, { lastTradeAt: sec - 60, txns: 900, volUsd: 50000 }),
    row("0x2", { lastTradeAt: sec - 60, txns: 90, volUsd: 5000 }),
  ];
  const t = trendingSplit(rows, now, 3);
  assert.deepEqual(t.pinned.map((r) => r.token), [SP]);
  assert.deepEqual(t.organic.map((r) => r.token), ["0x1", SP, "0x2"], "no fake rank: $STARKPAD keeps its honest place too");
  const PERPS = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd";
  assert.deepEqual(trendingSplit([...rows, row(PERPS, {})], now).pinned.map((r) => r.token), [SP, PERPS]);
  assert.deepEqual(trendingSplit(rows.filter((r) => r.token !== SP), now).pinned, []);
  assert.deepEqual(trendingSplit(rows.filter((r) => r.token !== SP), now, 1, rows).pinned.map((r) => r.token), [SP], "always pinned: taken from the full board when the list left it out");
  // own launches carry the market reader's cached activity (absent = unknown, "-")
  const [own] = boardRows([], [{ token: "0x1", name: "a", symbol: "A", quoteSymbol: "STRK", createdAt: now, activity: { lastTradeAt: sec, trades24h: 5, vol24Usd: 12 } }], [], 0.1);
  assert.deepEqual([own.lastTradeAt, own.txns, own.volUsd], [sec, 5, 12]);
  const [none] = boardRows([], [{ token: "0x2", name: "b", symbol: "B", quoteSymbol: "STRK", createdAt: now }], [], 0.1);
  assert.deepEqual([none.lastTradeAt, none.txns, none.volUsd], [null, null, null]);
  assert.match(read("app/api/starknet/launches/route.ts"), /activity: (locks\[i\] === "not-effective" \? null : )?activityOf\(l\.token\)/);
});

test("trending UI: the pinned group is labelled 'Featured' (no 'no paid boosts' on it); organic top 3 gold, #1 larger; no emoji medals", () => {
  for (const src of [ui, board]) {
    const pinned = src.slice(src.indexOf("data-trending-pinned"), src.indexOf("data-trending-organic"));
    assert.match(pinned, /<T>Featured<\/T>/);
    assert.doesNotMatch(pinned, /paid boost/i);
    assert.match(src, /rank=\{.*\(\(.*\+ 1\) as 1 \| 2 \| 3\)/);
    assert.match(src, /<RankMedal n=\{rank\} size=\{rank === 1 \? 22 : 18\}/);
  }
  assert.match(ui, /p\.k === "trending" \? "border-\[#E8B93A\]/, "Trending now panel: golden highlight");
  const medal = read("components/starknet/RankMedal.tsx");
  assert.match(medal, /<radialGradient/);
  assert.doesNotMatch(medal + ui.slice(ui.indexOf("trend.pinned")), /[\u{1F947}-\u{1F949}\u{1F3C6}\u{1F525}]/u);
});

test("$STARKPAD facts for listings: contract (copy + Voyager), X, Telegram, logo in the footer and the featured strip, JSON-LD + meta", () => {
  const facts = read("lib/starknet/starkpadToken.ts");
  assert.match(facts, /STARKPAD_X = "https:\/\/x\.com\/STARKPad_STRK"/);
  assert.match(facts, /STARKPAD_TG = "https:\/\/t\.me\/STARKPad_strknet"/);
  assert.match(facts, /voyager\.online\/token\/\$\{STARKPAD_TOKEN\}/);
  const block = read("components/starknet/StarkpadTokenBlock.tsx");
  assert.match(block, /navigator\.clipboard\?\.writeText\(STARKPAD_TOKEN\)/);
  assert.match(block, /alt="\$STARKPAD logo"/);
  const layout = read("app/(site)/starknet/layout.tsx");
  assert.match(layout, /<script type="application\/ld\+json" dangerouslySetInnerHTML=\{\{ __html: JSON\.stringify\(STARKPAD_JSONLD\) \}\} \/>/);
  assert.match(layout, /"token:contract": STARKPAD_TOKEN/);
  assert.match(layout, /data-starkpad-footer><StarkpadTokenBlock \/>/);
  assert.match(ui, /BigInt\(r\.token\) === BigInt\(STARKPAD_TOKEN\) && <StarkpadTokenBlock compact/);
  assert.doesNotMatch(layout, /"use client"/, "the layout stays a server component; the facts come from a plain module");
});
