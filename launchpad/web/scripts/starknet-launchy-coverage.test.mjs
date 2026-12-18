// Owner 2026-12-12: "pull launches from launchy as well .. not just ours, and only leave the big starkperps, no need to
// show the duplicates or rank them". (1) every launch of the other Ekubo pad reaches the board (the reader was capped
// at 600), merged by address, fail-soft; (2) only the real STARKPerps / $STARKPAD are listed: look-alikes (ours and
// theirs) are hidden from every list and search, the officials stay pinned, a look-alike's own page keeps its pill.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/starknet/launchyCrawl.ts");
const S = await import("../lib/starknet/tokenSearch.ts");
const { boardRows, viewRows, trendingSplit } = await import("../lib/starknet/boardRows.ts");
const { marketItems } = await import("../lib/starknet/marketGrid.ts");
const { barBoard } = await import("../lib/starknet/boardBar.ts");
const { lookalikeOf } = await import("../lib/starknet/lookalike.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const PERPS = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd";
const PAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const hex = (n) => "0x" + n.toString(16).padStart(64, "0");
const tok = (n, extra = {}) => ({ token: hex(n), symbol: `T${n}`, name: `Token ${n}`, v: 1, ...extra });

// A fake source: `n` tokens; trending = by n descending, newest = by n descending too; 20 a page; offset cursors.
function source(n, { down = false, refuse = () => false } = {}) {
  const calls = [];
  const all = Array.from({ length: n }, (_, i) => tok(n - i));
  const get = async (sort, cursor) => {
    calls.push(`${sort}:${cursor}`);
    if (down || refuse(sort, cursor)) return null;
    const off = cursor ? Number(cursor) : 0;
    const items = all.slice(off, off + 20);
    return { items, next: off + 20 < all.length ? String(off + 20) : "" };
  };
  return { get, calls, all };
}

test("crawl: a cold start reads 30 head pages, the sweep fills the rest; every launch ends up listed once", async () => {
  const src = source(923);
  let s = await C.crawlStep(null, src.get, { now: 1000 });
  assert.ok(s.list.length >= 600, "cold head");
  for (let i = 0; i < 12 && s.list.length < 923; i++) s = await C.crawlStep(s, src.get, { now: 2000 + i });
  assert.equal(s.list.length, 923);
  assert.equal(new Set(s.list.map((t) => t.token)).size, 923, "merged by address");
  // a warm step is light: 10 head + 1 newest + 6 sweep pages at most
  src.calls.length = 0;
  await C.crawlStep(s, src.get, { now: 9000 });
  assert.ok(src.calls.length <= 17, `requests per step ${src.calls.length}`);
});

test("crawl: merged and deduped by address (any spelling), the head's trending figures win", async () => {
  const prev = { at: 1, list: [tok(5, { v: 0 }), tok(4, { v: 0 })] };
  const get = async (sort) => ({ items: sort === "trending" ? [{ ...tok(5, { v: 2 }), token: "0x5" }] : [tok(5, { v: 3 }), tok(6)], next: "" });
  const s = await C.crawlStep(prev, get, { now: 10 });
  assert.deepEqual(s.list.map((t) => BigInt(t.token)), [5n, 6n], "head order, then new; 4 dropped: a whole sweep ran without it");
  assert.equal(s.list.filter((t) => BigInt(t.token) === 5n).length, 1);
  assert.equal(s.list.find((t) => BigInt(t.token) === 5n).v, 2);
  assert.ok(s.list.some((t) => BigInt(t.token) === 6n), "a new launch from the newest order");
});

test("crawl: fail-soft - source down keeps the held list and backs off; a cold start with the source down is empty", async () => {
  const held = { at: 5, list: [tok(1), tok(2)] };
  const s = await C.crawlStep(held, source(0, { down: true }).get, { now: 100_000 });
  assert.deepEqual(s.list, held.list);
  assert.equal(s.fails, 1);
  assert.equal(s.backoffUntil, 100_000 + C.BACKOFF_BASE_MS);
  assert.equal(C.crawlReady(s, 100_001), false);
  assert.equal(C.crawlReady(s, s.backoffUntil), true);
  const s2 = await C.crawlStep(s, source(0, { down: true }).get, { now: 200_000 });
  assert.equal(s2.backoffUntil, 200_000 + 2 * C.BACKOFF_BASE_MS, "doubles");
  const cold = await C.crawlStep(null, source(0, { down: true }).get, { now: 1 });
  assert.deepEqual(cold.list, []);
  // a refused sweep page: nothing lost, resumed later
  const src = source(200, { refuse: (sort, c) => sort === "newest" && c === "40" });
  const p = await C.crawlStep({ at: 1, list: [tok(999)] }, src.get, { now: 50, headPages: 1 });
  assert.ok(p.list.some((t) => BigInt(t.token) === 999n), "never pruned on a partial sweep");
  assert.equal(p.sweep.cursor, "40");
});

test("crawl: a token is dropped only after a whole sweep missed it (never for time passing)", async () => {
  const src = source(30);
  const stale = { at: 1, list: [tok(500)], seen: { [C.crawlKey(hex(500))]: 1 } };
  const s = await C.crawlStep(stale, src.get, { now: 10 ** 12 });
  assert.equal(s.list.length, 30);
  assert.ok(!s.list.some((t) => BigInt(t.token) === 500n));
  // idle a day, the source down: nothing dropped
  const idle = await C.crawlStep({ at: 1, list: [tok(500)] }, source(0, { down: true }).get, { now: 10 ** 12 });
  assert.equal(idle.list.length, 1);
});

test("server: external.ts runs the crawler (no 30-page cap), keeps the store key, serves the held list in a backoff", () => {
  const e = read("lib/server/starknet/external.ts");
  assert.match(e, /crawlStep\(cache, launchyPage\)/);
  assert.match(e, /if \(!crawlReady\(cache\)\) return Promise\.resolve\(cache\?\.list \?\? \[\]\);/);
  assert.match(e, /sort=newest&status=all&pair=all/);
  assert.doesNotMatch(e, /page < 30/);
  assert.match(e, /const KV_KEY = "starknet:external:launchy:v1";/);
});

// ── look-alikes
const LOOKS = [
  ["STARKPERPS", "STARKPerps"], ["STARKPerp", "x"], ["STRKPerps", "y"], ["Stark Perps", "z"], ["SP", "Stark Perps"], ["SP", "STARKPerps Token"],
  ["5TARKPERPS", "a"], ["STARKPAD", "StarkPad"], ["STARKPad_STRK", "STARK.NET"], ["STARK PAD", "b"], ["ЅTARKPERPS", "c"],
];
test("isImpersonator: case, spacing, plurals, digits-as-letters and other scripts; officials never", () => {
  for (const [symbol, name] of LOOKS) assert.equal(S.isImpersonator({ token: hex(77), symbol, name }), true, `${symbol} / ${name}`);
  assert.equal(S.isImpersonator({ token: PERPS, symbol: "STARKPERPS", name: "STARKPerps" }), false);
  assert.equal(S.isImpersonator({ token: PERPS.replace("0x0", "0X"), symbol: "STARKPERPS", name: "STARKPerps" }), false);
  assert.equal(S.isImpersonator({ token: PAD, symbol: "STARKPAD", name: "STARKPad" }), false);
  for (const [symbol, name] of [["SCAT", "STARKPAD CAT"], ["PERPS", "Perps"], ["STARK", "Stark"], ["STRK", "Starknet Token"], ["PADDY", "Paddy"]])
    assert.equal(S.isImpersonator({ token: hex(78), symbol, name }), false, `${symbol} / ${name} kept`);
});

const own = (token, symbol, name, extra = {}) => ({ token, symbol, name, quoteSymbol: "STRK", createdAt: Date.now() - 3_600_000, live: { priceUsd: 0.001, mcapUsd: 20_000, liquidityUsd: 900, soldPct: 10 }, activity: { lastTradeAt: Math.floor(Date.now() / 1000) - 60, trades24h: 90, vol24Usd: 5_000 }, ...extra });
const ext = (token, symbol, name) => ({ token, symbol, name, logo: "", quoteSymbol: "STRK", mcapUsd: 9_000, volume24hUsd: 4_000, change24hPct: 5, holders: 50, trades24h: 80, createdAt: Date.now() - 3_600_000, lastTradeAt: Math.floor(Date.now() / 1000) - 30, spark: [[Math.floor(Date.now() / 1000) - 30, 0.0001]] });
const FAKE1 = "0x032ff493c9c6261aab486c4bc4a19101a276ebe1c1ac37d80025b9f3eecbdd2e", FAKE2 = "0x0487ac27fb034ba336328c23018d920fa68c02c5290eb94d14b4143a53d33d63";
const FAKE3 = "0x04af28c6f158be29de40169b7f6c6b50ab8ffd9dcdd9ff487fad6da13dc27e05", FAKE4 = "0x0496272e73fe03561c4fddef3aff848ce0102ed0f660967094e784cdcf5e2b22";
const board = () => ({
  launches: [own(PERPS, "STARKPERPS", "STARKPerps"), own(FAKE1, "STARKPERPS", "STARKPerps"), own(FAKE2, "STARKPERPS", "STARKPerps"), own(hex(9), "SCAT", "STARKPAD CAT")],
  external: [ext(PAD, "STARKPAD", "STARKPad"), ext(FAKE3, "STARKPad_STRK", "STARK.NET"), ext(FAKE4, "STARKPAD", "StarkPad"), ext(hex(10), "MEME", "Meme")],
  featured: [PAD], stats: { strkUsd: 0.04 },
});
const F = { q: "", minLiq: 0, minVol: 0, maxAgeH: 0, hideNoLiq: false };
const FAKES = [FAKE1, FAKE2, FAKE3, FAKE4];
const has = (list, t, key = (x) => x.token) => list.some((x) => BigInt(key(x)) === BigInt(t));

test("board: look-alikes hidden from New, Trending, every tab, the grid and the bar; officials kept, pinned without a rank", () => {
  const b = board();
  const rows = boardRows(b.external, b.launches, b.featured, 0.04);
  for (const f of FAKES) assert.ok(!has(rows, f), f);
  for (const t of [PERPS, PAD, hex(9), hex(10)]) assert.ok(has(rows, t), t);
  for (const tab of ["trending", "new", "gainers", "volume", "starkpad"]) for (const f of FAKES) assert.ok(!has(viewRows(rows, tab, F, "trend", true), f));
  for (const q of ["starkperps", "stark", "starkpad", "0x032ff4"]) for (const f of FAKES) assert.ok(!has(viewRows(rows, "trending", { ...F, q }, "trend", true), f), q);
  const split = trendingSplit(viewRows(rows, "trending", F, "trend", true));
  assert.deepEqual(split.pinned.map((r) => BigInt(r.token)), [BigInt(PAD), BigInt(PERPS)]);
  const items = marketItems({ rows, curve: [{ token: hex(11), name: "Stark Perps", symbol: "SPERP", createdAt: 1, progress: 0.2, mcapUsd: 100, migrated: false }] });
  assert.ok(!has(items, hex(11)), "a curve look-alike card");
  for (const f of FAKES) assert.ok(!has(items, f));
  const bar = barBoard(b);
  for (const f of FAKES) assert.ok(!has([...bar.launches, ...bar.external], f), f);
});

test("search: board hits, the full list and recent never show a look-alike; a pasted address still opens its page", () => {
  const b = board();
  const rows = boardRows(b.external, b.launches, b.featured, 0.04);
  const hits = S.mergeHits(S.boardHits(rows, "starkperps"), [{ address: FAKE1, symbol: "STARKPERPS", name: "STARKPerps" }, { address: hex(12), symbol: "STRKPERP", name: "x" }, { address: PERPS, symbol: "STARKPERPS", name: "STARKPerps" }], 20, "starkperps");
  assert.deepEqual(hits.map((h) => BigInt(h.address)), [BigInt(PERPS)]);
  assert.equal(S.parseFelt(FAKE1), FAKE1);
  assert.match(read("components/starknet/TokenSearch.tsx"), /flagLookalikes\(hideImpersonators\(recent,/);
  assert.match(read("components/TerminalSearch.tsx"), /rankHits\(hideImpersonators\(mergeHits<Hit>\(server, \(local \?\? \[\]\) as Hit\[\]\), \(h\) => \(h\.chain === "starknet"/);
});

test("look-alike pill: a fake's own page still warns; the real STARKPerps and $STARKPAD never do", () => {
  assert.equal(lookalikeOf({ token: FAKE1, symbol: "STARKPERPS", name: "STARKPerps", source: "starkpad" }), "STARKPERPS");
  assert.equal(lookalikeOf({ token: FAKE4, symbol: "STARKPAD", name: "StarkPad", source: "launchy" }), "STARKPAD");
  assert.equal(lookalikeOf({ token: PERPS, symbol: "STARKPERPS", name: "STARKPerps", source: "starkpad" }), "");
  assert.equal(lookalikeOf({ token: PAD, symbol: "STARKPAD", name: "STARKPad", source: "featured" }), "");
});
