// A full market read of a token this server already read in full scans only the blocks since (2026-12-15: quiet tokens
// were re-scanned ~2M blocks back on every read, which kept the free nodes busy and market caps stale). lib/server/starknet/market.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../lib/server/starknet/market.ts", import.meta.url), "utf8");
const body = /export function rescanFrom\(c: \{ head: number \} \| undefined\): number \{([\s\S]*?)\n\}/.exec(src);
assert.ok(body, "rescanFrom is in market.ts");
const OVERLAP = Number(/export const RESCAN_OVERLAP = (\d+);/.exec(src)[1]);
const rescanFrom = new Function("RESCAN_OVERLAP", `return (c) => {${body[1]}}`)(OVERLAP);

test("the scan starts a few blocks before the last full read's head, or at 0 without one", () => {
  assert.equal(rescanFrom(undefined), 0);
  assert.equal(rescanFrom({ head: 0 }), 0, "a seeded context that never scanned");
  assert.equal(rescanFrom({ head: OVERLAP }), 0);
  assert.equal(rescanFrom({ head: 19_550_000 }), 19_550_000 - OVERLAP);
  assert.ok(OVERLAP >= 20 && OVERLAP <= 500);
});

test("only a token with a book takes the short scan, and it keeps what it knows", () => {
  assert.match(src, /const since = rescanFrom\(book \? ctxs\.get\(token\) : undefined\);/, "no book: the deep read goes all the way back");
  assert.match(src, /if \(since\) scanInfo\.keyed = ctxs\.get\(token\)!\.keyed;/, "an empty probe must not forget how the token logs transfers");
  assert.match(src, /coreTxs\(token, Number\(head\), maxTrades, since, scanInfo\)/);
  assert.match(src, /probe\.events\.length > 0 \? probe\.events\.every\(\(e\) => e\.keys\.length === 3\) : info\.keyed \?\? false;/);
  assert.match(src, /swaps: since \? Math\.max\(recent\.length, book\?\.length \?\? 0\) : recent\.length/, "the count never drops to the few new trades");
  // the context (and so the next scan's start) moves only after a read that got its pools and trades
  assert.ok(src.indexOf("const trades = await tradesOf(token, unread, receipts") < src.indexOf("ctxs.set(token, { head: scanInfo.head"));
});

test("the pool index: background reads reuse an answer for 10 min, and a refusal falls back to the last answer", () => {
  assert.match(src, /export const indexFreshMs = \(background: boolean\): number => \(background \? 600_000 : 60_000\);/);
  assert.match(src, /Date\.now\(\) - held\.at < indexFreshMs\(snInBackground\(\)\) \? held\.j : null/);
  assert.match(src, /else if \(held\) j = held\.j;/, "a refused index read keeps the pair's last list");
  assert.match(src, /return \{ ok: !!j, pools: listed \};/, "with no answer ever, the read still reports the index unread");
});
