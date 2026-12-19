// STARKPad's promoted tokens (owner 2026-12-12: STARKPerps "prominently at all times, with marketcap and volume and
// price change"): lib/starknet/featuredTokens.ts is the one config list; a promotion is labelled "Featured" and never
// takes a rank. Pure parts + a source check of the three surfaces (FeaturedCard / FeaturedSide / StarkpadTrendingBar).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const T = await import("../lib/starknet/featuredTokens.ts");
const F = await import("../lib/starknet/featuredSide.ts");
const { barBoard } = await import("../lib/starknet/boardBar.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const PERPS = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd";
const STOCK = "0x075d2df3538c96034ad4c9b15d6912da1f271fce4ba8c16292a7f642a809ba2a";   // owner 2026-12-19: $STARKSTOCK pinned first
const NOW_MS = 1_800_000_000_000, NOW = NOW_MS / 1000;

test("the config: STARKStock then STARKPerps are the promoted tokens, STARKPad-branded fields, no other launchpad named", () => {
  assert.equal(T.FEATURED_EXTRA.length, 2);
  const [s0, p] = T.FEATURED_EXTRA;
  assert.equal(BigInt(s0.token), BigInt(STOCK));
  assert.deepEqual([s0.symbol, s0.name, s0.quoteSymbol], ["STARKSTOCK", "STARKStock", "STARKPAD"]);
  assert.equal(T.ecosystemTagOf(STOCK), T.ECOSYSTEM_TAG);
  assert.deepEqual(T.PINNED_FEATURED.map((t) => BigInt(t)), [BigInt(T.STARKPAD_PIN), BigInt(STOCK), BigInt(PERPS)]);
  assert.equal(BigInt(p.token), BigInt(PERPS));
  assert.equal(p.symbol, "STARKPERPS");
  assert.equal(p.name, "STARKPerps");
  assert.equal(p.quoteSymbol, "STRK");
  assert.equal(T.FEATURED_TAG, "Featured");
  // any spelling of the address matches; others do not
  assert.ok(T.isFeaturedExtra(PERPS.toUpperCase().replace("0X", "0x")));
  assert.ok(T.isFeaturedExtra("0x5024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd"));
  assert.ok(!T.isFeaturedExtra("0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"));
  assert.ok(!T.isFeaturedExtra("not-an-address"));
  assert.doesNotMatch(src("lib/starknet/featuredTokens.ts"), /launchy|unipad|🔥|⭐/i);
});

test("featuredExtras: the board's own item when present, else the stub (every figure unknown); config order, one each", () => {
  const stub = (p) => ({ token: p.token, symbol: p.symbol, mcapUsd: null, stub: true });
  assert.deepEqual(T.featuredExtras(null, stub), [{ token: STOCK, symbol: "STARKSTOCK", mcapUsd: null, stub: true }, { token: PERPS, symbol: "STARKPERPS", mcapUsd: null, stub: true }]);
  const board = [{ token: "0xabc", mcapUsd: 1 }, { token: "0x5024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd", symbol: "STARKPERPS", mcapUsd: 12_345 }];
  const got = T.featuredExtras(board, stub);
  assert.equal(got.length, 2);
  assert.equal(got[1], board[1], "the board's own item, figures untouched");
  const list = [{ token: "0x2", symbol: "B", name: "B", quoteSymbol: "STRK" }, { token: "0x1", symbol: "A", name: "A", quoteSymbol: "STRK" }, { token: "0x02", symbol: "B", name: "B", quoteSymbol: "STRK" }];
  assert.deepEqual(T.featuredExtras([], stub, list).map((i) => i.symbol), ["B", "A"]);
  assert.deepEqual(T.featuredExtras([], stub, []), [], "an empty config promotes nothing");
});

test("pinTrending: the pinned row takes no rank; the ranked list keeps its organic order and numbers; the token keeps its own ranked row", () => {
  const ranked = [{ token: "0xa" }, { token: PERPS }, { token: "0xc" }];
  const out = T.pinTrending(ranked, [{ token: PERPS, pin: true }, { token: PERPS.toUpperCase().replace("0X", "0x") }]);
  assert.deepEqual(out.pinned, [{ token: PERPS, pin: true }], "one pinned row per token");
  assert.deepEqual(out.ranked.map((r) => r.item.token), ["0xa", PERPS, "0xc"], "organic order unchanged, the token still ranks #2");
  assert.deepEqual(out.ranked.map((r) => r.rank), [1, 2, 3], "numbering starts at 1 under the pin");
  assert.equal(ranked.length, 3, "input not mutated");
  const none = T.pinTrending(ranked, []);
  assert.deepEqual(none.ranked.map((r) => [r.item.token, r.rank]), [["0xa", 1], [PERPS, 2], ["0xc", 3]]);
});

test("the Trending block's organic order does not move for a promoted token (launchPicks is untouched by the pin)", () => {
  const row = (o) => ({ token: "0x1", symbol: "T", name: "Tok", source: "qubyt", quoteSymbol: "STRK", priceUsd: null, ch5m: null, ch1h: null, ch6h: null, ch24h: null, volUsd: null, liqUsd: null, mcapUsd: null, txns: null, holders: null, createdAt: 0, lastTradeAt: null, ...o });
  const rows = [
    row({ token: "0xa1", volUsd: 9_000, txns: 90, lastTradeAt: NOW - 60 }),
    row({ token: PERPS, symbol: "STARKPERPS", source: "starkpad", volUsd: 50, txns: 2, lastTradeAt: NOW - 70_000 }),
    row({ token: "0xa3", volUsd: 5_000, txns: 50, lastTradeAt: NOW - 120 }),
  ];
  const list = F.launchPicks(rows, null, "trending", { nowMs: NOW_MS });
  const order = list.map((r) => r.token);
  assert.equal(order.at(-1), PERPS, "least active: last, as the board ranks it");
  const { ranked, pinned } = T.pinTrending(list, [rows[1]]);
  assert.deepEqual(ranked.map((r) => r.item.token), order);
  assert.deepEqual(ranked.map((r) => r.rank), [1, 2, 3]);
  assert.equal(pinned.length, 1);
});

test("the bar's cut of the board keeps the promoted token on every page", () => {
  const ext = (i, o = {}) => ({ token: "0x" + (1000 + i).toString(16), name: `Coin ${i}`, symbol: `C${i}`, quoteSymbol: "STRK", mcapUsd: 90_000, volume24hUsd: 60_000 - i * 900, change24hPct: 1, holders: 5, trades24h: 400 - i * 5, createdAt: NOW_MS - 86_400_000, lastTradeAt: NOW - 30 - i * 200, spark: [[NOW, 1]], ...o });
  const b = { external: [...Array.from({ length: 30 }, (_, i) => ext(i)), ext(99, { token: PERPS, symbol: "STARKPERPS", name: "STARKPerps", volume24hUsd: 1, trades24h: 1, lastTradeAt: NOW - 80_000 })], launches: [], older: [], featured: [], stats: { strkUsd: 0.1 } };
  const cut = barBoard(b, 4, NOW_MS);
  assert.ok(cut.external.some((t) => BigInt(t.token) === BigInt(PERPS)), "kept although it is not in the top rows");
  assert.equal(cut.external.length, 5, "the top 4 plus the promoted token, nothing else");
});

test("the surfaces: a labelled second Featured card, one unranked pinned row on Trending and on the strip", () => {
  const grid = src("components/starknet/MarketGrid.tsx");
  assert.match(grid, /from "@\/lib\/starknet\/featuredTokens"/);
  assert.match(grid, /<FeaturedCard key=\{i\.token\} i=\{i\} tag=\{FEATURED_TAG\}/, "the promoted card carries the Featured tag");
  assert.match(grid, /pinned=\{phonePins\}/, "owner 2026-12-12: $STARKPAD and STARKPerps pinned on every list");
  const card = src("components/starknet/FeaturedCard.tsx");
  assert.match(card, /\{tag && <FeaturedTag text=\{tag\} \/>\}/);
  const side = src("components/starknet/FeaturedSide.tsx");
  const pinRow = side.slice(side.indexOf("function PinnedRow"), side.indexOf("function Row("));
  assert.ok(pinRow.length > 100);
  assert.doesNotMatch(pinRow, /data-side-rank|\{rank\}/, "a pinned row has no rank number");
  assert.match(pinRow, /\{FEATURED_TAG\}/);
  assert.match(pinRow, /Vol 24h/);
  assert.match(pinRow, /mcapUsd/);
  assert.match(pinRow, /<Change v=\{p\.ch24h\} \/>/);
  assert.match(side, /rank=\{n \+ 1\}/, "the ranked rows keep their organic numbers");
  const bar = src("components/starknet/StarkpadTrendingBar.tsx");
  assert.match(bar, /pinTrending\(list0, featuredPins\(items\)\)\.pinned/, "the pinned chips: $STARKPAD, then STARKPerps (owner 2026-12-12)");
  assert.match(bar, /\{FEATURED_TAG\}/);
  assert.match(bar, /const fresh = trendingTop\(items, TRENDING_TOP, flagged\);/, "the strip's organic list is unchanged");
  for (const f of [grid, card, side, bar]) assert.doesNotMatch(f, /UniPad|Launchy/);
});
