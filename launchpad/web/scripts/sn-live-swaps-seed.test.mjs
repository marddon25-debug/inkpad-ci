// The Live swaps strip opens with the newest STORED landed trades (owner 2026-12-09: "the trade history is not active").
// Run: node --experimental-strip-types --test scripts/sn-live-swaps-seed.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const S = await import("../lib/starknet/swapStrip.ts");
const read = (p) => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), "utf8");
const ev = (o = {}) => ({ t: "0x1", s: "buy", v: 12, h: "0xaa", at: 100, ...o });

test("seed: stored trades fill an empty strip newest first, with their ticker", () => {
  const c = S.seedSwaps([], [ev({ h: "0x1", at: 10, y: "ABC" }), ev({ h: "0x3", at: 30, s: "sell", y: "XYZ" }), ev({ h: "0x2", at: 20 })]);
  assert.deepEqual(c.map((x) => x.h), ["0x3", "0x2", "0x1"]);
  assert.equal(c[0].y, "XYZ");
  assert.equal(S.swapLabel(c[0], undefined ?? c[0].y, (n) => `$${n}`), "Sell $XYZ $12");
});

test("seed: a live trade that landed before the seed answer stays first; repeats are dropped; capped", () => {
  let c = S.mergeSwaps([], [ev({ h: "0xlive", at: 500 })]);
  c = S.seedSwaps(c, [ev({ h: "0xlive", at: 500 }), ev({ h: "0xold", at: 50 })]);
  assert.deepEqual(c.map((x) => x.h), ["0xlive", "0xold"]);
  const many = S.seedSwaps([], Array.from({ length: 40 }, (_, i) => ev({ h: `0x${i}`, at: i })));
  assert.equal(many.length, S.SWAP_STRIP_MAX); assert.equal(many[0].at, 39);
});

test("seed: nothing usable changes nothing; a ticker must look like a ticker", () => {
  const c = S.mergeSwaps([], [ev()]);
  assert.equal(S.seedSwaps(c, []), c); assert.equal(S.seedSwaps(c, null), c);
  assert.equal(S.seedSwaps([], [{ t: "0x1", s: "sent", v: 1, h: "0x2", at: 1 }]).length, 0, "a sent trade never shows");
  assert.equal(S.seedSwaps([], [ev({ y: "<b>x</b>" })])[0].y, undefined);
});

test("server: stored landed trades only, merged per transaction, memoised, public route rate limited", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /export function snRecentSwaps\(\): RecentSwap\[\]/);
  assert.match(ix, /readTrades<T>\(st\.id, \{ since: nowS - RECENT_SWAPS_WINDOW_S, limit: 60 \}\)/);
  // (every Starknet tape read goes through snGuard since 2026-12-10: pending rows out, then the pool rule)
  const rs = ix.slice(ix.indexOf("export function snRecentSwaps"), ix.indexOf("tradeEventsOf(kept, nowS, RECENT_SWAPS_WINDOW_S)"));
  assert.match(rs, /const kept = snGuard\(st\.id, win\);/, "a pending trade never shows");
  assert.match(ix, /function snGuard<[^]*?rows\.filter\(\(t\) => !t\.pending\)/);
  assert.match(ix, /tradeEventsOf\(kept, nowS, RECENT_SWAPS_WINDOW_S\)/, "merged per transaction like the live stream");
  assert.match(ix, /now - recentSwapsMemo\.at < 15_000/);
  const r = read("app/api/starknet/recent-swaps/route.ts");
  assert.match(r, /rateLimit\(`sn:recentswaps:\$\{callerIp\(req\)\}`, 30, 60_000\)/);
  assert.match(r, /\{ swaps: snRecentSwaps\(\)(\.filter\(\(x\) => !HIDDEN_TOKENS\.some\(\(h\) => BigInt\(h\) === BigInt\(x\.t\)\)\))? \}/);
  assert.match(read("components/starknet/LiveSwapsStrip.tsx"), /symbolOf\(c\.t\) \?\? c\.y/);
});
