// Big-buy toasts (owner 2026-12-07: "for buys over 500 usd, it needs to be shown as notifications, but once at a time..
// and only about starkpad tokens"): lib/starknet/bigBuys.ts (which trades ring), bigBuyQueue.ts (one at a time),
// priceBus.ts (once per tx), the indexer's ours-only gate and the stream's `bigbuy` event.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./alias-hook.mjs", import.meta.url));
const BB = await import("../lib/starknet/bigBuys.ts");
const Q = await import("../lib/starknet/bigBuyQueue.ts");
const B = await import("../lib/starknet/priceBus.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const NOW = 1_800_000_000;
const leg = (o) => ({ time: NOW - 5, side: "buy", priceUsd: 1, tokenAmount: 100, quoteAmount: 10, valueUsd: 100, trader: "0xw1", txHash: "0xaa", pool: "0x1:0x2:1", ...o });
const ev = (h, o = {}) => ({ token: "0x39db", symbol: "STARKPAD", logo: "", valueUsd: 600, trader: "0xw", txHash: h, time: NOW, ...o });

test("threshold: $500 and up rings, $499.99 doesn't; sells, pending, unknown USD and old buys never", () => {
  assert.equal(BB.BIG_BUY_USD, 500);
  const hits = BB.bigBuysOf([
    leg({ txHash: "0x1", valueUsd: 500 }),
    leg({ txHash: "0x2", valueUsd: 499.99 }),
    leg({ txHash: "0x3", valueUsd: 9_000, side: "sell" }),
    leg({ txHash: "0x4", valueUsd: 9_000, pending: true }),
    leg({ txHash: "0x5", valueUsd: NaN }),
    leg({ txHash: "0x6", valueUsd: 9_000, time: NOW - BB.BIG_BUY_MAX_AGE_S - 1 }),
  ], NOW);
  assert.deepEqual(hits.map((h) => h.txHash), ["0x1"]);
  assert.equal(hits[0].valueUsd, 500);
});

test("merge before threshold: two pools' legs of one buy are one buy ($300 + $250 = $550 rings once)", () => {
  const split = [leg({ txHash: "0xab", valueUsd: 300, pool: "0x1:0x2:1" }), leg({ txHash: "0xab", valueUsd: 250, pool: "0x1:0x2:2" })];
  assert.deepEqual(BB.bigBuysOf(split, NOW).map((h) => [h.txHash, h.valueUsd]), [["0xab", 550]]);
  const twoBig = [leg({ txHash: "0xcd", valueUsd: 600, pool: "0x1:0x2:1" }), leg({ txHash: "0xcd", valueUsd: 700, pool: "0x1:0x2:2" })];
  assert.equal(BB.bigBuysOf(twoBig, NOW).length, 1, "never two toasts for one buy");
  assert.equal(BB.bigBuysOf([leg({ txHash: "0xef", valueUsd: 300 }), leg({ txHash: "0xef", valueUsd: 300 })], NOW).length, 0, "the same fill twice is not summed");
});

test("ours only: the indexer rings $STARKPAD and STARKPad launches (curve too), never an external token", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  assert.match(ix, /const snOurs = \(st: StreamState, termOurs\?: boolean\) => snAlways\(st\) \|\| st\.ours \|\| !!termOurs \|\| !!getStream\(streamId\("sncurve", "starknet", st\.token\)\)\?\.ours;/);
  assert.match(ix, /if \(chain === "starknet" && landed\.length && snOurs\(st, d\.ours\)\) \{\n\s+for \(const b of bigBuysOf\(landed,/, "landed trades of ours only");
  assert.equal((ix.match(/publishBigBuy\(/g) || []).length, 3, "three publishers: Ekubo tapes and the swap watch's ingest (both gated), the curve pad (ours by construction)");
  assert.match(ix, /if \(snOurs\(st, snap\?\.ours\)\) for \(const b of bigBuysOf\(trades, now\)\) publishBigBuy\(/, "the ingest rings ours only");
  assert.match(ix, /void curveLiveTrades\(st\.token, list\)/);
  const r = read("app/api/starknet/prices/stream/route.ts");
  assert.match(r, /detachBig = subscribeBigBuys\(\(b\) => send\("bigbuy", b\)\);/);
  assert.match(r, /const big = q\.get\("bigbuys"\) === "1";/);
});

test("queue: one at a time, the next on close / timeout, past 5 waiting the oldest goes", () => {
  assert.equal(Q.TOAST_MS, 4_000);
  let q = Q.emptyQueue();
  q = Q.enqueue(q, ev("0x1"));
  assert.equal(q.showing.txHash, "0x1");
  for (let i = 2; i <= 8; i++) q = Q.enqueue(q, ev(`0x${i}`));
  assert.equal(q.showing.txHash, "0x1", "never two at once");
  assert.deepEqual(q.waiting.map((x) => x.txHash), ["0x4", "0x5", "0x6", "0x7", "0x8"], "the oldest waiting dropped");
  q = Q.advance(q);
  assert.equal(q.showing.txHash, "0x4");
  for (let i = 0; i < 5; i++) q = Q.advance(q);
  assert.equal(q.showing, null);
  assert.equal(q.waiting.length, 0);
});

test("dedupe: a tx is shown once per session (any spelling) and published once per process", () => {
  let q = Q.emptyQueue(["0xabc"]);
  q = Q.enqueue(q, ev("0x0ABC"));
  assert.equal(q.showing, null, "seen in this session (restored from sessionStorage)");
  q = Q.enqueue(q, ev("0xdef"));
  q = Q.advance(q);
  q = Q.enqueue(q, ev("0x0def"));
  assert.equal(q.showing, null, "shown and closed: never again");
  const got = [];
  const off = B.subscribeBigBuys((b) => got.push(b));
  assert.equal(B.publishBigBuy(ev("0x0777"), NOW), true);
  assert.equal(B.publishBigBuy(ev("0x777"), NOW), false, "a second read of the same tx");
  off();
  assert.equal(got.length, 1);
  assert.deepEqual(B.recentBigBuys(NOW).map((b) => b.txHash), ["0x777"], "kept a minute for a stream that opens");
  assert.equal(B.recentBigBuys(NOW + 61).length, 0);
  const c = read("components/starknet/BigBuyToasts.tsx");
  assert.match(c, /sessionStorage\.setItem\(SEEN_KEY/);
  assert.match(c, /const on = useStarkpadActive\(\);/, "STARKPad pages only");
});
