#!/usr/bin/env node
// THE OWNER DASHBOARD'S NUMBERS (lib/ownerStats.ts; read by lib/server/ownerStats.ts for GET /api/owner/stats).
//
//   - the trade-index read runs on a READ-ONLY connection, in a worker thread, from the same source text the server
//     runs; a transaction stored twice counts once, pending rows and absurd values are left out, wallets are counted
//     once per window however their address is spelled;
//   - the points, referral, launch and stock-order summaries count only what their stores hold;
//   - the route answers only to the platform account's signature, keeps its answer at least 5 minutes, and nothing
//     in the server half runs at boot, on a timer or against a chain.
//
// Offline: a temporary SQLite file, no node, no network.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/ownerStats.ts");
const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-stats-"));
const file = path.join(dir, "trades.sqlite");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const NOW = 1_800_000_000; // unix s
const DAY = 86_400;
const TOK_A = "0x0aaa", TOK_B = "0x0bbb", TOK_C = "0x0ccc", STARKPAD = "0x0039db4c";
const tradeStats = new Function(`${S.TRADE_STATS_FN}; return tradeStats;`)();
const input = (over = {}) => ({ path: file, now: NOW, ours: [STARKPAD], maxUsd: S.TRADE_USD_MAX, budgetMs: 15_000, maxStreams: 3_000, ...over });

{
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE trades (s TEXT NOT NULL, k TEXT NOT NULL, tx TEXT NOT NULL, side TEXT NOT NULL, li INTEGER NOT NULL, t INTEGER NOT NULL, b INTEGER NOT NULL, j TEXT NOT NULL, PRIMARY KEY (s, k)) WITHOUT ROWID;
    CREATE INDEX trades_stbl ON trades (s, t, b, li);
    CREATE TABLE streams (id TEXT PRIMARY KEY, j TEXT NOT NULL);
    CREATE TABLE snaps (id TEXT PRIMARY KEY, at INTEGER NOT NULL, j TEXT NOT NULL);
  `);
  const stream = (kind, token, ours, synced = 1) => db.prepare("INSERT INTO streams VALUES (?, ?)").run(`${kind}|starknet|${token}`, JSON.stringify({ id: `${kind}|starknet|${token}`, kind, chain: "starknet", token, ours, synced }));
  let n = 0;
  const put = (s, tx, t, j, side = "buy") => db.prepare("INSERT INTO trades VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(s, `${tx}:${n++}`, tx, side, 0, t, 0, JSON.stringify(j));
  const term = (token, tx, ageSec, valueUsd, trader, extra = {}) => put(`term|starknet|${token}`, tx, NOW - ageSec, { time: NOW - ageSec, side: "buy", valueUsd, trader, txHash: tx, ...extra });
  const curve = (token, tx, ageSec, strk, feeStrk, user) => put(`sncurve|starknet|${token}`, tx, NOW - ageSec, { tx, time: NOW - ageSec, user, isBuy: true, quote: String(BigInt(strk) * 10n ** 18n), fees: String(BigInt(Math.round(feeStrk * 1000)) * 10n ** 15n) });

  stream("term", TOK_A, true, 5);
  stream("term", TOK_B, false, 4);
  stream("term", STARKPAD, false, 3); // not flagged ours in the store: ours by the always-on list
  stream("sncurve", TOK_C, true, 2);
  stream("term", TOK_C, false, 1); // a curve launch's pool tape is ours through its curve stream
  db.prepare("INSERT INTO streams VALUES (?, ?)").run("evm|arc-mainnet|0x1", JSON.stringify({ id: "evm|arc-mainnet|0x1", kind: "evm", chain: "arc-mainnet", token: "0x1" }));
  db.prepare("INSERT INTO snaps VALUES (?, ?, ?)").run(`term|starknet|${TOK_A}`, 1, JSON.stringify({ info: { symbol: "AAA" } }));

  term(TOK_A, "0xa1", 3_600, 100, "0x01");            // 1 h ago
  term(TOK_A, "0xa1", 3_600, 40, "0x01");             // the same transaction stored again (a smaller leg): once, at 100
  term(TOK_A, "0xa2", 3 * DAY, 50, "0x0001");         // 3 days ago, the same wallet spelled with padding
  term(TOK_A, "0xa3", 20 * DAY, 10, "0x02");          // 20 days ago
  term(TOK_A, "0xa4", 40 * DAY, 999, "0x03");         // outside 30 days
  term(TOK_A, "0xa5", 600, 77, "0x04", { pending: true }); // not landed: never counted
  term(TOK_A, "0xa6", 600, 5e9, "0x05");              // an absurd value: left out, wallet and all
  term(TOK_B, "0xb1", 7_200, 30, "0x06");             // another app's token
  term(STARKPAD, "0xs1", 100, 7, "0x07");
  term(TOK_C, "0xc9", 200, 3, "0x08");
  curve(TOK_C, "0xc1", 1_800, 200, 2.6, "0x01");      // 200 STRK, 2.6 STRK fees
  curve(TOK_C, "0xc1", 1_800, 100, 1.3, "0x09");      // a second buy in the same transaction (a bundle): its own trade
  curve(TOK_C, "0xc2", 10 * DAY, 50, 0.65, "0x09");
  put("evm|arc-mainnet|0x1", "0xe1", NOW - 60, { valueUsd: 1e6, trader: "0xee" });
  db.close();
}

test("the trade index: windows, one row per transaction, pending and absurd rows left out", () => {
  const r = tradeStats(DatabaseSync, input());
  assert.equal(r.ok, true);
  assert.equal(r.partial, false);
  assert.deepEqual(r.streams, { pool: 4, curve: 1 });
  assert.deepEqual(r.pool[1], { trades: 4, usd: 100 + 30 + 7 + 3 });
  assert.deepEqual(r.pool[7], { trades: 5, usd: 140 + 50 });
  assert.deepEqual(r.pool[30], { trades: 6, usd: 200 });
  // STARKPad only: the flagged launch, $STARKPAD by the always-on list, the curve launch's pool tape; never TOK_B
  assert.deepEqual(r.poolOurs[1], { trades: 3, usd: 110 });
  assert.deepEqual(r.poolOurs[30], { trades: 5, usd: 170 });
  assert.equal(r.curve[1].trades, 2);
  assert.equal(r.curve[1].strk, 300);
  assert.ok(Math.abs(r.curve[1].feesStrk - 3.9) < 1e-9);
  assert.equal(r.curve[30].trades, 3);
  assert.equal(r.curve[30].strk, 350);
});

test("the trade index: a wallet counts once per window, whatever its spelling; other chains never count", () => {
  const r = tradeStats(DatabaseSync, input());
  // 24 h: 0x1 (pool and curve), 0x6, 0x7, 0x8, 0x9. Not 0x4 (pending), 0x5 (absurd), 0xee (another chain).
  assert.equal(r.traders[1], 5);
  assert.equal(r.traders[7], 5); // 0x0001 three days ago is 0x1 again
  assert.equal(r.traders[30], 6); // + 0x2
  assert.equal(r.tradersOurs[1], 4); // without TOK_B's 0x6
  const today = r.days.find((d) => d.day === Math.floor((NOW - 100) / DAY));
  assert.ok(today && today.traders >= 1);
  assert.equal(r.days.reduce((a, d) => a + d.trades, 0), 6);
  assert.equal(r.days.reduce((a, d) => a + d.curveStrk, 0), 350);
  assert.deepEqual(r.days.map((d) => d.day), [...r.days.map((d) => d.day)].sort((a, b) => b - a), "newest day first");
});

test("the trade index: top tokens by 30-day volume, with the stored symbol and the STARKPad flag", () => {
  const r = tradeStats(DatabaseSync, input());
  assert.deepEqual(r.topPool.map((t) => [t.token, t.symbol, t.ours, t.usd1, t.usd7, t.usd30, t.trades]), [
    [TOK_A, "AAA", true, 100, 150, 160, 3],
    [TOK_B, "", false, 30, 30, 30, 1],
    [STARKPAD, "", true, 7, 7, 7, 1],
    [TOK_C, "", true, 3, 3, 3, 1],
  ]);
  assert.deepEqual(r.topCurve, [{ token: TOK_C, trades: 3, strk1: 300, strk7: 300, strk30: 350 }]);
});

test("the trade index: a stream cap marks the answer partial instead of passing a part off as the whole", () => {
  const r = tradeStats(DatabaseSync, input({ maxStreams: 1 }));
  assert.equal(r.partial, true);
  assert.equal(r.streams.pool + r.streams.curve, 1);
  assert.equal(r.topPool[0].token, TOK_A, "the most recently synced stream is read first");
});

test("the trade index is opened read-only", () => {
  const before = fs.readFileSync(file);
  tradeStats(DatabaseSync, input());
  assert.ok(before.equals(fs.readFileSync(file)), "the file is unchanged");
  assert.match(S.TRADE_STATS_FN, /readOnly:\s*true/);
  assert.match(S.TRADE_STATS_FN, /query_only\s*=\s*1/);
  assert.doesNotMatch(S.TRADE_STATS_FN, /\b(INSERT|UPDATE|DELETE|CREATE|DROP|wal_checkpoint)\b/);
  const ro = new DatabaseSync(file, { readOnly: true });
  assert.throws(() => ro.exec("DELETE FROM trades"));
  ro.close();
});

test("the worker program posts the same answer, and an unreadable file is an error, not zeros", async () => {
  const run = (workerData) => new Promise((resolve, reject) => {
    const w = new Worker(S.TRADE_STATS_WORKER, { eval: true, workerData });
    w.once("message", resolve);
    w.once("error", reject);
  });
  const viaWorker = await run(input());
  const direct = tradeStats(DatabaseSync, input());
  delete viaWorker.ms; delete direct.ms;
  assert.deepEqual(viaWorker, direct);
  const bad = await run(input({ path: path.join(dir, "missing.sqlite") }));
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
});

test("points: wallets that paid a STARKPad fee today, this week and this season", () => {
  const now = Date.UTC(2026, 11, 15, 12); // a Tuesday
  const d = Math.floor(now / 86_400_000), wk = Math.floor((now - 4 * 86_400_000) / (7 * 86_400_000));
  const st = {
    season: 3, seasonStart: now - 20 * 86_400_000,
    wallets: {
      "0x1": { s: 500, w: 100, wk, dp: 100, d, n: 4, legs: [] },
      "0x2": { s: 250, w: 50, wk, dp: 0, d: d - 1, n: 2, legs: [] },
      "0x3": { s: 1_000, w: 0, wk: wk - 1, dp: 0, d: d - 9, n: 7, legs: [] },
      "0x4": { s: 0, w: 0, wk, dp: 0, d, n: 0, legs: [] }, // only voided round trips: not a trader
    },
    tokens: { "0xaa": { wk, u: 12.5 }, "0xbb": { wk, u: 2.5 }, "0xcc": { wk: wk - 1, u: 99 } },
  };
  assert.deepEqual(S.summarizePoints(st, now), {
    season: 3, seasonStart: st.seasonStart, wallets: 3, walletsWeek: 2, walletsToday: 1, trades: 13,
    feesWeekUsd: 15, feesSeasonFloorUsd: 17.5, topFeeTokensWeek: [{ token: "0xaa", usd: 12.5 }, { token: "0xbb", usd: 2.5 }],
  });
  assert.equal(S.summarizePoints(null, now), null, "an unread ledger is unknown, never zero");
  assert.equal(S.summarizePoints({}, now), null);
});

test("referrals: owed and paid per token, exact", () => {
  const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
  const quotes = [{ address: STRK, symbol: "STRK", decimals: 18 }, { address: "0x53", symbol: "USDC", decimals: 6 }];
  const st = {
    bind: { "0xa": "r1", "0xb": "r1", "0xc": "r2" },
    books: {
      r1: { owed: { [STRK]: "1500000000000000000", "0x53": "2000000" }, paid: { [STRK]: "500000000000000000" }, trades: 5, referred: 2 },
      r2: { owed: {}, paid: { "0x0053": "1000000" }, trades: 1, referred: 1 },
      r3: { owed: { "0x99": "7" }, paid: {}, trades: 0, referred: 0 },
    },
  };
  const r = S.summarizeReferrals(st, quotes);
  assert.equal(r.referrers, 3);
  assert.equal(r.referrersOwed, 2);
  assert.equal(r.boundTraders, 3);
  assert.equal(r.trades, 6);
  assert.deepEqual(r.owed.map((o) => [o.symbol, o.raw, o.amount]), [["", "7", NaN], ["STRK", "1500000000000000000", 1.5], ["USDC", "2000000", 2]]);
  assert.deepEqual(r.paid.map((o) => [o.symbol, o.amount]), [["STRK", 0.5], ["USDC", 1]]);
  assert.equal(S.summarizeReferrals(null, quotes), null);
});

test("launches: new in each window, seconds or milliseconds", () => {
  const now = Date.UTC(2026, 11, 15);
  const idx = [
    { token: "0x1", symbol: "ONE", name: "", createdAt: now - 3_600_000 },
    { token: "0x2", symbol: "TWO", name: "", createdAt: Math.floor((now - 3 * 86_400_000) / 1000) },
    { token: "0x3", symbol: "OLD", name: "", createdAt: now - 90 * 86_400_000 },
  ];
  const r = S.summarizeLaunches(idx, now);
  assert.equal(r.total, 3);
  assert.deepEqual(r.new, { 1: 1, 7: 2, 30: 2 });
  assert.deepEqual(r.latest.map((x) => x.symbol), ["ONE", "TWO", "OLD"]);
  assert.equal(S.summarizeLaunches(null, now), null);
});

test("stock orders: money counts only once the payment landed on Starknet", () => {
  const now = Date.UTC(2026, 11, 15, 12);
  const o = (over) => ({ hash: "0x1", side: "buy", ticker: "NVDA", state: "confirmed", created: now - 3_600_000, ls: { amount6: "97500000" }, extraFee6: "2500000", ...over });
  const r = S.summarizeStockOrders([
    o({ hash: "0xa", state: "delivered", snTx: "0xfeed" }),            // paid and delivered: 100 USDC, 2.5 fee
    o({ hash: "0xb" }),                                                // confirmed only: nothing moved
    o({ hash: "0xc", side: "sell", ticker: "TSLA", state: "delivered", extraFee6: undefined, snTx: "0xburn", created: now - 2 * 86_400_000 }),
    o({ hash: "0xd", state: "refunded", snTx: "0xpaid", created: now - 10 * 86_400_000, ls: { amount6: "195000000" }, extraFee6: "5000000" }),
    o({ hash: "0xe", created: now - 45 * 86_400_000, snTx: "0xold" }), // older than every window
    null, { side: "other" },
  ], now);
  assert.equal(r.total, 5);
  assert.deepEqual(r.win[1], { orders: 2, buys: 2, sells: 0, delivered: 1, paidBuys: 1, buyUsdc: 100, feeUsdc: 2.5 });
  assert.deepEqual(r.win[7], { orders: 3, buys: 2, sells: 1, delivered: 2, paidBuys: 1, buyUsdc: 100, feeUsdc: 2.5 });
  assert.deepEqual(r.win[30], { orders: 4, buys: 3, sells: 1, delivered: 2, paidBuys: 2, buyUsdc: 300, feeUsdc: 7.5 });
  assert.deepEqual(r.byState, { delivered: 2, confirmed: 2, refunded: 1 });
  assert.deepEqual(r.topTickers, [{ ticker: "NVDA", orders: 3, buyUsdc: 300 }, { ticker: "TSLA", orders: 1, buyUsdc: 0 }]);
  assert.equal(r.days.reduce((a, d) => a + d.feeUsdc, 0), 7.5);
  assert.equal(r.latest[0].created, now - 3_600_000);
  assert.equal(r.latest.find((x) => x.hash === "0xc").usdc, null, "a sale's amount is not a buy amount");
});

test("the server half: owner signature, one kept answer, on request only, stored data only", () => {
  const route = src("app/api/owner/stats/route.ts"), server = src("lib/server/ownerStats.ts"), page = src("app/(site)/owner/stats/page.tsx");
  assert.match(route, /snConditionAuthorized\(req, V2\.platformRecipient\)/);
  assert.ok(route.indexOf("snConditionAuthorized(") < route.indexOf("ownerStats()"), "the signature is checked before anything is read");
  assert.match(route, /status: 403/);
  const ttl = /OWNER_STATS_TTL_MS = (\d+) \* 60_000/.exec(server);
  assert.ok(ttl && Number(ttl[1]) >= 5, "the answer is kept at least 5 minutes");
  for (const [name, text] of [["server", server], ["route", route]]) {
    assert.doesNotMatch(text, /setInterval\(|fetch\(|snCall\(|getEvents|starknet\/rpc|tradeIndexer|viem/, `${name}: no timer, no HTTP, no chain`);
  }
  assert.match(server, /resourceLimits/);
  assert.match(server, /terminate\(\)/, "a read that runs long is stopped");
  // the page: one request per press, the same owner gate as the other Starknet owner cards
  assert.doesNotMatch(page, /usePoll|setInterval|setTimeout/);
  assert.match(page, /sameAddress\(address, V2\.platformRecipient\)/);
  assert.match(page, /ensureSnAuth\(conn, address\)/);
  // owner copy rules: STARKPad, beta wording for perps, no emoji, no other-brand names
  assert.doesNotMatch(page, /UniPad|Robinhood|Launchy|\p{Extended_Pictographic}/u);
  for (const m of page.matchAll(/STARKPerps[^"'`<\n]{0,12}/g)) assert.match(m[0], /^STARKPerps \(beta\)/);
});
