import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

// lib/tokenStats.ts imports its sibling without an extension (the app's bundler resolves it).
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./devWallets" && context.parentURL?.endsWith("/lib/tokenStats.ts")) return nextResolve("./devWallets.ts", context);
  return nextResolve(specifier, context);
} });
const { devSoldFrom, tapeWindow, hotScore, hotInputOf, sortTokens, ageShort, isNewLaunch, buyShare } = await import("../lib/tokenStats.ts");
const { canonical, devSet, isDev, linkedFromLaunchTransfers } = await import("../lib/devWallets.ts");

const NOW = 1_800_000_000;
const CREATOR = "0xC0FFEE0000000000000000000000000000000001";
const BUNDLE = "0xb0b0000000000000000000000000000000000002";
const OTHER = "0x0ther00000000000000000000000000000000003".replace("0ther", "0aaaa");
const POOL = "0x9999999999999999999999999999999999999999";
const PAD = "0x8888888888888888888888888888888888888888";

const tr = (side, trader, tokens, base, ago) => ({ side, trader, tokens, base, time: NOW - ago });

test("dev sold: sells by the creator AND by wallets it funded in the launch tx, case-insensitive", () => {
  const dev = new Set([CREATOR.toLowerCase(), BUNDLE.toLowerCase()]);
  const trades = [
    tr("buy", CREATOR, 50_000_000, 1, 5000),
    tr("sell", CREATOR.toUpperCase().replace("0X", "0x"), 10_000_000, 0.4, 4000),
    tr("sell", BUNDLE, 5_000_000, 0.2, 3000),
    tr("sell", OTHER, 99_000_000, 3, 2000), // not dev
    tr("buy", BUNDLE, 1_000_000, 0.1, 1000), // a dev BUY is not a sell
  ];
  const d = devSoldFrom(trades, dev);
  assert.equal(d.tokens, 15_000_000);
  assert.equal(d.txs, 2);
  assert.ok(Math.abs(d.pctSupply - 1.5) < 1e-9);
  assert.equal(d.lastAt, NOW - 3000);
  assert.ok(Math.abs(d.base - 0.6) < 1e-9);
});

test("dev sold: a clean tape is a MEASURED zero; Starknet felts match padded or not", () => {
  const d = devSoldFrom([tr("buy", CREATOR, 1, 1, 10)], new Set([CREATOR.toLowerCase()]));
  assert.deepEqual([d.tokens, d.txs, d.pctSupply], [0, 0, 0]);
  const felt = "0x0" + "00ab".repeat(4);
  const s = devSoldFrom([tr("sell", "0xab00ab00ab00ab", 1000, 1, 10)], new Set([felt]));
  assert.equal(s.txs, 1);
  assert.equal(canonical("0x000ABc"), "0xabc");
});

test("dev wallets: launch-tx recipients minus creator, pad plumbing, pool and dead", () => {
  const transfers = [
    { from: "0x0000000000000000000000000000000000000000", to: PAD },
    { from: PAD, to: POOL },
    { from: PAD, to: CREATOR },
    { from: PAD, to: BUNDLE },
    { from: PAD, to: BUNDLE },
    { from: PAD, to: "0x000000000000000000000000000000000000dEaD" },
  ];
  const linked = linkedFromLaunchTransfers(transfers, CREATOR, new Set([PAD, POOL]));
  assert.deepEqual(linked, [canonical(BUNDLE)]);
  const d = { creator: CREATOR, linked };
  assert.equal(isDev(d, BUNDLE.toUpperCase().replace("0X", "0x")), true);
  assert.equal(isDev(devSet(d), OTHER), false);
});

test("tape window: 24h volume, 1h volume, buys/sells, distinct and first-time buyers", () => {
  const w = tapeWindow([
    tr("buy", "0xa", 1, 10, 30 * 3600), // older than 24h: only seeds first-buy history
    tr("buy", "0xa", 1, 2, 2 * 3600),
    tr("buy", "0xb", 1, 3, 1800),
    tr("sell", "0xc", 1, 1, 600),
  ], NOW);
  assert.equal(w.volume24hBase, 6);
  assert.equal(w.vol1hBase, 4);
  assert.deepEqual([w.buys24h, w.sells24h, w.buyers24h], [2, 1, 2]);
  assert.equal(w.newBuyers6h, 1); // 0xb is new; 0xa bought 30h ago
  assert.equal(w.lastTradeAt, NOW - 600);
});

const base = { vol1hUsd: 2000, volume24hUsd: 10_000, buys24h: 40, sells24h: 10, buyers24h: 50, newBuyers6h: 20, lastTradeAt: NOW - 60, createdAt: NOW - 3600, devSold: null, topHolderPct: 3, devHoldsBps: 100 };

test("hot score: active, broad, buy-heavy and fresh scores high; unknown never pays out", () => {
  const h = hotScore(base, NOW);
  assert.ok(h.score > 70, `score ${h.score}`);
  assert.equal(h.coverage, 1);
  const dead = hotScore({ ...base, vol1hUsd: 0, volume24hUsd: 0, buys24h: 0, sells24h: 0, buyers24h: 0, newBuyers6h: 0, lastTradeAt: 0 }, NOW);
  assert.ok(dead.score < 2, `dead ${dead.score}`);
  const unknown = hotScore({ ...base, vol1hUsd: null, volume24hUsd: null, buys24h: null, sells24h: null, buyers24h: null, newBuyers6h: null, lastTradeAt: null }, NOW);
  assert.equal(unknown.score, null, "recency alone is not enough to rank");
});

test("hot score: decays with time since the last trade", () => {
  const a = hotScore(base, NOW).score;
  const b = hotScore({ ...base, lastTradeAt: NOW - 6 * 3600 }, NOW).score;
  assert.ok(Math.abs(b / a - Math.exp(-1)) < 0.02);
});

test("hot score: dev sold and concentration cut the score", () => {
  const clean = hotScore(base, NOW).score;
  const sold = hotScore({ ...base, devSold: { tokens: 50_000_000, pctSupply: 5, txs: 1, lastAt: NOW - 100, base: 1 } }, NOW);
  assert.ok(Math.abs(sold.score / clean - 0.5) < 0.01);
  assert.equal(sold.penalties[0].key, "devSold");
  const heavy = hotScore({ ...base, devSold: { tokens: 300_000_000, pctSupply: 30, txs: 3, lastAt: NOW, base: 1 } }, NOW);
  assert.ok(Math.abs(heavy.score / clean - 0.3) < 0.01, "floor 0.3");
  const whale = hotScore({ ...base, topHolderPct: 25 }, NOW);
  assert.ok(Math.abs(whale.score / clean - 0.6) < 0.01);
  const devBag = hotScore({ ...base, devHoldsBps: 1200 }, NOW);
  assert.ok(Math.abs(devBag.score / clean - 0.8) < 0.01);
});

test("hot input: a missing stats record is all-unknown, not zeros", () => {
  const i = hotInputOf(null, NOW - 10);
  assert.equal(i.vol1hUsd, null);
  assert.equal(i.devSold, null);
  assert.equal(i.createdAt, NOW - 10);
});

test("sorts: trending by USD volume with unknown last; KYC filters; hot by score", () => {
  const mk = (address, vol, hot, kyc = false, createdAt = 0) => ({ address, createdAt, mcapUsd: 0, mcapBase: 0, kyc, stats: vol === undefined ? null : { volume24hUsd: vol, vol1hUsd: 0 }, hot: hot === undefined ? null : { score: hot } });
  const list = [mk("a", null, 10), mk("b", 500, null, true), mk("c", 0, 50), mk("d", 9000, 5, true), mk("e", undefined)];
  assert.deepEqual(sortTokens(list, "trending").map((t) => t.address).slice(0, 3), ["d", "b", "c"]);
  assert.deepEqual(sortTokens(list, "kyc").map((t) => t.address), ["d", "b"]);
  assert.deepEqual(sortTokens(list, "hot").map((t) => t.address).slice(0, 3), ["c", "a", "d"]);
});

test("age labels and the New highlight", () => {
  assert.equal(ageShort(NOW - 180, NOW), "3m");
  assert.equal(ageShort(NOW - 5 * 3600, NOW), "5h");
  assert.equal(ageShort(NOW - 2 * 86400, NOW), "2d");
  assert.equal(ageShort(0, NOW), "");
  assert.equal(isNewLaunch(NOW - 3600, NOW), true);
  assert.equal(isNewLaunch(NOW - 90_000, NOW), false);
  assert.equal(isNewLaunch(0, NOW), false, "unknown age is not New");
  assert.equal(buyShare({ buys24h: 3, sells24h: 1 }), 0.75);
  assert.equal(buyShare({ buys24h: 0, sells24h: 0 }), null);
});
