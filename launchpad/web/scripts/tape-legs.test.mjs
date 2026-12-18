// Terminal trade history (owner 2026-12-07: "on trades history, you gotta fix it"): newest first, one row per
// transaction + wallet + side, no pending rows, Load more. lib/tapeLegs.ts + the server's pending rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const L = await import("../lib/tapeLegs.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const STRK = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const TOK = "0x39db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const leg = (o) => ({ time: 100, side: "sell", priceUsd: 3e-5, tokenAmount: 1000, quoteAmount: 10, valueUsd: 0.03, trader: "0xa", txHash: "0x1", pool: `${TOK}:${STRK}:0x1:0x2`, ...o });

test("a sell split over two pools is one row: amounts and USD summed, price from the totals", () => {
  const a = leg({ tokenAmount: 2_545_000, valueUsd: 76.36, quoteAmount: 1000, pool: `${TOK}:${STRK}:0x1` });
  const b = leg({ tokenAmount: 55_000, valueUsd: 1.67, quoteAmount: 20, pool: `0x033068f6:${TOK}:0x2` });
  const [r, ...rest] = L.mergeTxLegs([a, b]);
  assert.equal(rest.length, 0);
  assert.equal(r.legs, 2);
  assert.equal(r.tokenAmount, 2_600_000);
  assert.ok(Math.abs(r.valueUsd - 78.03) < 1e-9);
  assert.ok(Math.abs(r.priceUsd - 78.03 / 2_600_000) < 1e-15);
  assert.equal(r.quoteAmount, 0, "two quote assets: the quote sum is unknown, not mixed");
});

test("same quote: quote amounts add up; an unknown USD leg leaves the USD unknown", () => {
  const [r] = L.mergeTxLegs([leg({ quoteAmount: 10 }), leg({ quoteAmount: 5, pool: `${STRK}:${TOK}:0x9` })]);
  assert.equal(r.quoteAmount, 15);
  const [u] = L.mergeTxLegs([leg({}), leg({ valueUsd: 0 })]);
  assert.equal(u.valueUsd, 0);
  assert.equal(u.priceUsd, 3e-5, "the first leg's price when USD is unknown");
});

test("different wallets, sides or transactions stay apart; a lone fill is returned as is", () => {
  const a = leg({}), b = leg({ trader: "0xb" }), c = leg({ side: "buy" }), d = leg({ txHash: "0x2" });
  const out = L.mergeTxLegs([a, b, c, d]);
  assert.equal(out.length, 4);
  assert.equal(out[0], a);
});

test("rows newest first, the newest n kept (the cap never keeps the oldest)", () => {
  const asc = Array.from({ length: 500 }, (_, i) => leg({ time: i, txHash: `0x${i.toString(16)}` }));
  const rows = L.tapeRows(asc, 60);
  assert.equal(rows.length, 60);
  assert.equal(rows[0].time, 499);
  assert.equal(rows[59].time, 440);
});

test("server: a pending (pre-confirmed) trade is never a row; stored ones are hidden and settled by receipt", () => {
  const m = read("lib/server/starknet/market.ts");
  const wp = m.slice(m.indexOf("function withPending"), m.indexOf("const fulls"));
  assert.doesNotMatch(wp, /trades: \[\.\.\.v\.trades/, "pre-confirmed trades are not added to the market's trades");
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /const landed = trades\.filter\(\(t\) => !\(t as \{ pending\?: boolean \}\)\.pending\);\n\s+if \(landed\.length\) \(record\(st, landed\)/);
  // (2026-12-10: the tape read and the big-buys window go through snGuard, which drops pending rows first)
  assert.match(ix, /function snGuard<[^]*?const kept = snSane\(rows\.filter\(\(t\) => !t\.pending\)/);
  for (const fn of ["function termTrades", "function scanBigBuys"]) {
    const body = ix.slice(ix.indexOf(fn), ix.indexOf("\n}\n", ix.indexOf(fn)));
    assert.match(body, /const kept = snGuard\((?:id|st\.id), win\);/, `${fn}: stored pending rows skipped`);
  }
  // (2026-12-09: started, never awaited by the stream's run: scripts/sn-watch-deadline.test.mjs)
  assert.match(ix, /if \(st\.chain === "starknet"\) void settlePending\(st\)/);
  // (the receipt rule moved to a pure verdict, 2026-12-07 audit: scripts/sn-pending-verdict.test.mjs)
  assert.match(read("lib/server/starknet/pendingVerdict.ts"), /execution_status === "SUCCEEDED" && \/\^ACCEPTED_ON_L\[12\]\$\/\.test/);
  assert.match(read("lib/server/tradeStore.ts"), /export function settlePendingTx\(id: string, tx: string, ok: boolean\): number/);
  // the stored tape is the newest N, oldest first (the client shows it reversed)
  assert.match(ix, /trades: all\.slice\(-TERM_TAPE\)/);
  assert.match(read("lib/server/tradeStore.ts"), /ORDER BY t DESC, b DESC, li DESC LIMIT \?"\)\.all\(id, limit\)/);
});

test("terminal: merged rows newest first, Load more, unknown amounts '-', outlier only when every leg is", () => {
  const p = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(p, /data-tape-more>(Load more|\{olderBusy \? "Loading…" : "Load more"\})<\/button>/);
  assert.match(p, /\{t\.tokenAmount > 0 \? fmtCompact\(t\.tokenAmount\) : "-"\}/);
  assert.match(p, /return !!v && v\[1\] > 0 && v\[1\] === v\[0\];/);
  assert.match(p, /t\.side === "buy" \? "tp-buy" : "tp-sell"/, "buys green, sells red");
});

test("Load more past the first 400: ?before=<time>:<tx> pages, the list de-duplicated, the chart untouched", () => {
  const r = read("app/api/terminal/[address]/route.ts");
  assert.match(r, /const m = \/\^\(\\d\{1,12\}\):\(0x\[0-9a-fA-F\]\{1,64\}/);
  assert.match(r, /terminalOlderAnswer\(streamChain, key, \{ t: Number\(m\[1\]\), tx: m\[2\] \}, 200\)/);
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /const page = readTradesBefore</);
  assert.match(ix, /const kept = snGuard\(id, page\.trades as T\[\]\);/, "older pages: the same guards, no pending rows");
  const p = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(p, /fetch\(`\$\{termUrl\}&before=\$\{encodeURIComponent\(cur\)\}`\)/);
  assert.match(p, /const seen = new Set\(allTrades\.map\(tapeKey\)\);\n\s+const out = \[\.\.\.older\.filter\(\(t\) => !seen\.has\(tapeKey\(t\)\)\), \.\.\.allTrades\];/);
  assert.match(p, /const tape = useMemo\(\(\) => tapeRows\(listTrades, tapeN\), \[listTrades, tapeN\]\);/);
  assert.match(p, /fromTerminalTrades\(\(snChart \? \(chartFills\(allTrades [^\n]*?\?\? mainPoolFills\(fillsForQuote\(allTrades/, "the chart reads allTrades, not the paged list");
});

// Audit 2026-12-07: the same fill reached twice (a hash spelled with another case or leading zeros by another source,
// two copies of a poll) was SUMMED: the row showed double the tokens and USD.
test("repro: a duplicated leg (hash case / zero padding) is counted once, never doubled", () => {
  const a = leg({ txHash: "0x0ABC", tokenAmount: 1000, valueUsd: 76.36 });
  const dup = leg({ txHash: "0xabc", tokenAmount: 1000, valueUsd: 76.36 });
  const side = leg({ txHash: "0xabc", tokenAmount: 20, valueUsd: 1.67, pool: `${TOK}:${STRK}:0x9:0x2` });
  const rows = L.mergeTxLegs([a, dup, side]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tokenAmount, 1020);
  assert.equal(rows[0].legs, 2);
  assert.ok(Math.abs(rows[0].valueUsd - 78.03) < 1e-9);
  // distinct wallets / sides still never merge
  assert.equal(L.mergeTxLegs([a, leg({ txHash: "0xabc", trader: "0xb" }), leg({ txHash: "0xabc", side: "buy" })]).length, 3);
});
