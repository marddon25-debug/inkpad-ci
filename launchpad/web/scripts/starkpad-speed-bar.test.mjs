// STARKPad speed pass 2026-12-08, item 2: the trending bar's own cut of the board (lib/starknet/boardBar.ts), served
// by GET /api/starknet/launches?live=1&bar=1 to the pages that show no board. Same shape, the bar's top rows only.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { barBoard, barFlagged, BAR_KEEP } = await import("../lib/starknet/boardBar.ts");
const { boardRows } = await import("../lib/starknet/boardRows.ts");
const { marketItems, tokenKey, trendingTop, TRENDING_TOP, STARKPAD_TOKEN_ADDR } = await import("../lib/starknet/marketGrid.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NOW_MS = 1_800_000_000_000, NOW = NOW_MS / 1000;
const addr = (n) => "0x" + n.toString(16).padStart(64, "0");
const ext = (i, o = {}) => ({
  token: addr(1000 + i), name: `Coin ${i}`, symbol: `C${i}`, logo: `https://logos.example/${i}.webp`, quoteSymbol: "STRK",
  mcapUsd: 90_000 - i * 100, volume24hUsd: 60_000 - i * 900, change24hPct: (i % 9) - 4, holders: 50 + i, trades24h: 400 - i * 5,
  createdAt: NOW_MS - 86_400_000 * (i + 1), lastTradeAt: NOW - 30 - i * 200, ch5m: 0.1, ch1h: 0.2, ch6h: 0.3, url: "https://other.example", links: { website: "https://x.example" },
  spark: Array.from({ length: 40 }, (_, k) => [NOW - 30_000 + k * 750, 0.001 + ((i + k) % 7) / 10_000]), ...o,
});
const own = (i, o = {}) => ({
  token: addr(5000 + i), name: `Launch ${i}`, symbol: `L${i}`, creator: addr(9000 + i), quote: addr(1), quoteSymbol: "STRK", pool: { token0: addr(1), token1: addr(5000 + i), fee: "1", tickSpacing: 1, extension: addr(2) },
  startMcapUsd: 5000, pooledPct: 80, createdAt: NOW_MS - 3_600_000 * (i + 1), profile: { image: `/api/starknet/launches?image=${addr(5000 + i)}`, description: "x".repeat(300), updatedAt: 1 },
  live: { priceUsd: 0.002 + i / 1000, mcapUsd: 20_000 + i, liquidityUsd: 3000, soldPct: 12 }, lpLock: "locked",
  activity: { lastTradeAt: NOW - 120 - i * 60, trades24h: 500 - i * 20, vol24Usd: 58_000 - i * 3000, holders: 20 }, ...o,
});
/** A board as the route builds it: the featured token first, 60 other-pad tokens, 6 launches, 2 names-only launches. */
function board() {
  return {
    external: [
      ext(0, { token: STARKPAD_TOKEN_ADDR, name: "STARKPad", symbol: "STARKPAD", logo: "/starkpad-512.png", volume24hUsd: 10, trades24h: 1, lastTradeAt: NOW - 80_000 }),
      ...Array.from({ length: 60 }, (_, i) => ext(i + 1)),
      ext(70, { symbol: "STARKPAD", name: "STARKPad", volume24hUsd: 9e9, trades24h: 9e6 }), // a look-alike with the most volume
    ],
    launches: [
      ...Array.from({ length: 5 }, (_, i) => own(i)),
      own(7, { lpLock: "not-effective", activity: null }), // never trending (live-contract audit H-1)
    ],
    older: [{ token: addr(7001), symbol: "OLD1", name: "Old 1", createdAt: 1 }, { token: addr(7002), symbol: "OLD2", name: "Old 2", createdAt: 2 }],
    featured: [STARKPAD_TOKEN_ADDR],
    vetted: { [addr(5000)]: { note: "checked" } }, ownUnread: false, ownSource: "store",
    stats: { count: 8, external: 62, strkUsd: 0.05, liquidityUsd: 123, locked: null, feeBps: 100, owner: addr(3) },
  };
}
/** Exactly what StarkpadTrendingBar draws from a board answer: token, ticker, logo, 24 h change, price. */
function barOf(d, nowMs) {
  const rows = boardRows(d.external ?? [], d.launches, d.featured ?? [], d.stats?.strkUsd ?? 0, Math.floor(nowMs / 1000), d.older ?? []);
  const price = new Map(rows.map((r) => [tokenKey(r.token), r.priceUsd]));
  return trendingTop(marketItems({ rows }), TRENDING_TOP, barFlagged, nowMs).map((i) => ({ token: i.token, symbol: i.symbol, logo: i.logo, ch24h: i.ch24h, price: price.get(tokenKey(i.token)) ?? null }));
}

test("the cut draws the same bar as the whole board, now and for the minutes a cached copy lives", () => {
  const full = board();
  const cut = barBoard(full, BAR_KEEP, NOW_MS);
  assert.equal(barOf(full, NOW_MS).length, TRENDING_TOP);
  // 0 s; a poll later; the CDN's stale window (60 s) + the route cache's (300 s)
  for (const dt of [0, 30_000, 90_000, 360_000]) assert.deepEqual(barOf(cut, NOW_MS + dt), barOf(full, NOW_MS + dt), `+${dt} ms`);
  // owner 2026-12-12: no fake rank; the featured token rides along in the cut (the bar pins it, labelled) and ranks on its own activity
  assert.ok([...cut.external, ...cut.launches].some((t) => tokenKey(t.token) === tokenKey(STARKPAD_TOKEN_ADDR)), "the pinned token is always in the cut");
  assert.notEqual(barOf(cut, NOW_MS)[0].token, STARKPAD_TOKEN_ADDR, "it is not forced to #1");
  assert.ok(barOf(cut, NOW_MS).every((c) => c.price !== null && c.price > 0), "prices survive the cut (the spark's last point / the launch's live read)");
});

test("only the bar's top rows, in the served order, and never a flagged or not-effectively-locked one", () => {
  const full = board();
  const cut = barBoard(full, BAR_KEEP, NOW_MS);
  assert.equal(BAR_KEEP, 16);
  assert.ok(BAR_KEEP > TRENDING_TOP, "a margin over the bar's 10");
  assert.equal(cut.external.length + cut.launches.length + cut.older.length, BAR_KEEP + 1, "the top BAR_KEEP plus the pinned $STARKPAD (not top on its own activity)");
  const order = (list, of) => list.map((t) => of.findIndex((x) => x.token === t.token));
  for (const [a, b] of [[cut.external, full.external], [cut.launches, full.launches]]) {
    const idx = order(a, b);
    assert.ok(idx.every((n, k) => n >= 0 && (k === 0 || n > idx[k - 1])), "rows keep their served order (ties sort by it)");
  }
  const tokens = new Set([...cut.external, ...cut.launches, ...cut.older].map((t) => t.token));
  assert.ok(!tokens.has(addr(1070)), "the look-alike is not in the cut, whatever its volume");
  assert.ok(!tokens.has(addr(5007)), "a launch whose lock is not effective is not in the cut");
  assert.deepEqual(cut.featured, full.featured);
  // fewer tokens than the cut holds: every one of them, nothing invented
  const small = barBoard({ launches: [own(0)], external: [ext(1), ext(2)], stats: { strkUsd: 0.05 } }, BAR_KEEP, NOW_MS);
  assert.deepEqual([small.external.length, small.launches.length, small.older.length, small.featured.length], [2, 1, 0, 0]);
  // an empty or half-read board answers an empty cut, never throws
  assert.deepEqual(barBoard({ launches: [] }), { launches: [], external: [], older: [], featured: [], stats: { strkUsd: 0 } });
  // names-only launches (the board's `older`) fill the cut only when nothing else is left, as names only
  const thin = barBoard({ launches: [], external: [ext(1)], older: full.older, stats: { strkUsd: 0.05 } }, BAR_KEEP, NOW_MS);
  assert.deepEqual(thin.older, full.older);
});

test("only the fields the bar reads: same shape, a few KB", () => {
  const full = board();
  const cut = barBoard(full, BAR_KEEP, NOW_MS);
  assert.deepEqual(Object.keys(cut).sort(), ["external", "featured", "launches", "older", "stats"]);
  assert.deepEqual(cut.stats, { strkUsd: 0.05 });
  for (const t of cut.external) {
    assert.deepEqual(Object.keys(t).sort(), ["change24hPct", "createdAt", "holders", "lastTradeAt", "logo", "mcapUsd", "name", "quoteSymbol", "spark", "symbol", "token", "trades24h", "volume24hUsd"]);
    assert.equal(t.spark.length, 1, "the price history is cut to its last point (the price)");
    const was = full.external.find((x) => x.token === t.token);
    assert.deepEqual(t.spark[0], was.spark.at(-1));
    for (const k of ["mcapUsd", "volume24hUsd", "change24hPct", "holders", "trades24h", "lastTradeAt", "logo", "symbol", "name"]) assert.equal(t[k], was[k], k);
  }
  assert.ok(cut.launches.length > 0, "STARKPad launches rank in the bar too");
  for (const l of cut.launches) {
    for (const k of Object.keys(l)) assert.ok(["token", "name", "symbol", "quoteSymbol", "createdAt", "official", "live", "profile", "activity", "lpLock"].includes(k), k);
    assert.deepEqual(Object.keys(l.profile), ["image"], "the logo only: no description or links");
    assert.deepEqual(Object.keys(l.activity).sort(), ["lastTradeAt", "trades24h", "vol24Usd"]);
    const was = full.launches.find((x) => x.token === l.token);
    assert.deepEqual(l.live, was.live);
  }
  // a row with no history or no live read stays unknown ("-" in the bar), never a made-up number
  const bare = barBoard({ launches: [own(0, { live: null, activity: null, profile: undefined })], external: [ext(1, { spark: [] })], stats: { strkUsd: 0.05 } }, BAR_KEEP, NOW_MS);
  assert.deepEqual(bare.external[0].spark, []);
  assert.equal(bare.launches[0].live, null);
  assert.equal(bare.launches[0].activity, null);
  assert.ok(!("profile" in bare.launches[0]));
  assert.ok(barOf(bare, NOW_MS).every((c) => c.price === null));
  assert.ok(JSON.stringify(cut).length < JSON.stringify(full).length * 0.15, `${JSON.stringify(cut).length} of ${JSON.stringify(full).length} bytes`);
  assert.ok(JSON.stringify(cut).length < 12_000);
});

test("the route answers the cut on ?bar, under its own cache key, with the board's cache headers", () => {
  const r = src("app/api/starknet/launches/route.ts");
  const at = r.indexOf('if (u.searchParams.has("bar")) return NextResponse.json(barBoard(board), { headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=60" } });');
  assert.ok(at > 0, "the bar's cut, cached as the board is");
  assert.ok(at < r.indexOf('u.searchParams.get("full") === "1" ? board'), "answered before the whole board");
  assert.ok(at > r.indexOf("const board = (boardMemo ? boardMemo.v"), "from the one shared board build (no second build)");
  // without "bar" in the key, ?live=1&bar=1 and ?live=1 would share one cached answer: Discover would get the cut
  assert.match(r, /const LAUNCHES_PARAMS = \[[^\]]*"live"[^\]]*"bar"[^\]]*\] as const;/);
  assert.match(r, /import \{ barBoard \} from "@\/lib\/starknet\/boardBar";/);
});

test("the bar asks for the cut everywhere but Discover, and keeps its list while the URL swaps", () => {
  const bar = src("components/starknet/StarkpadTrendingBar.tsx");
  assert.match(bar, /import \{ barFlagged as flagged, type BarBoard \} from "@\/lib\/starknet\/boardBar";/, "one flagged rule for the server's cut and the bar");
  assert.match(bar, /const discover = isDiscoverPath\(usePathname\(\) \?\? ""\);/);
  assert.match(bar, /withBase\(discover \? TRENDING_BOARD_URL : TRENDING_BAR_URL\)/);
  assert.equal((bar.match(/usePoll</g) ?? []).length, 1, "one poll: never the board and the cut together");
  assert.match(bar, /if \(q\.data\) shown\.current = q\.data;\n  const d = q\.data \?\? shown\.current;/);
  // Discover's path rule, as written in the bar
  const rule = new RegExp(bar.match(/const isDiscoverPath = \(path: string\) => \/(.+?)\/\.test\(path\);/)[1]);
  for (const p of ["/starknet", "/starknet/"]) assert.ok(rule.test(p), p);
  for (const p of ["/starknet/docs", "/starknet/terms", "/starknet/whitepaper", "/terminal/0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779", "/", ""]) assert.ok(!rule.test(p), p);
});
