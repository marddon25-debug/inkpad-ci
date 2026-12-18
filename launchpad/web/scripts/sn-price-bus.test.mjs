// Starknet live prices (owner 2026-12-07: "prices needs to be updated in real time"): the indexer's landed prices go
// out through ONE in-process bus and ONE SSE stream per tab; cards, the trending bar, the terminal header and the
// chart's last candle follow them within ~1-3 s of an accepted block. lib/starknet/priceBus.ts, liveApply.ts,
// swapTokens.ts; lib/server/starknet/swapWatch.ts; app/api/starknet/prices/stream; lib/client/snLivePrices.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const B = await import("../lib/starknet/priceBus.ts");
const A = await import("../lib/starknet/liveApply.ts");
const W = await import("../lib/starknet/swapTokens.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOK = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";

test("bus: changed prices only, coalesced into one batch per window, one key per token", async () => {
  const got = [];
  const off = B.subscribePrices((b) => got.push(b));
  assert.equal(B.publishPrice({ token: TOK, priceUsd: 3e-5, mcapUsd: 30_000, change24h: -5, lastTradeAt: 100 }), true);
  assert.equal(B.publishPrice({ token: TOK.replace("0x0", "0x"), priceUsd: 3e-5, mcapUsd: 30_000, change24h: -5, lastTradeAt: 100 }), false, "same token, same figures: not resent");
  assert.equal(B.publishPrice({ token: TOK, priceUsd: 3.1e-5, mcapUsd: 31_000, change24h: -4, lastTradeAt: 101 }), true);
  assert.equal(B.publishPrice({ token: "0x123", priceUsd: 2, mcapUsd: 0, lastTradeAt: 0 }), true);
  assert.equal(B.publishPrice({ token: "0x124", priceUsd: 0 }), false, "no price: nothing");
  assert.equal(B.publishPrice({ token: "nope", priceUsd: 1 }), false);
  assert.equal(got.length, 0, "nothing before the window closes");
  await sleep(B.COALESCE_MS + 80);
  assert.equal(got.length, 1, "a burst is ONE message");
  const byT = new Map(got[0].map((x) => [x.t, x]));
  assert.equal(byT.size, 2);
  assert.deepEqual(byT.get(B.priceKey(TOK)), { t: B.priceKey(TOK), p: 3.1e-5, m: 31_000, c: -4, at: 101 }, "the newest of the burst");
  assert.deepEqual(byT.get("0x123"), { t: "0x123", p: 2, m: 0, c: null, at: 0 }, "unknown market cap 0, unknown change null");
  off();
  B.publishPrice({ token: TOK, priceUsd: 4e-5, lastTradeAt: 102 });
  await sleep(B.COALESCE_MS + 80);
  assert.equal(got.length, 1, "unsubscribed: no more batches");
  assert.equal(B.priceSnapshot(new Set([B.priceKey(TOK)]))[0].p, 4e-5, "the snapshot holds the last price for a new stream");
  assert.equal(B.priceSnapshot(new Set(["0xdead"])).length, 0);
});

test("swap watch: both tokens of every Ekubo Swapped event, once each", () => {
  const ev = (t0, t1) => ({ keys: ["0xsel"], data: ["0xlocker", t0, t1, "0x0", "0x1", "0x0"] });
  assert.deepEqual(W.swapTokensOf([ev(TOK, "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"), ev(TOK, "0x5"), { keys: [], data: [] }, ev("0x0", "zz")]).sort(),
    [B.priceKey(TOK), "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "0x5"].sort());
});

test("pages: a tick wins only when it is not older than what was polled", () => {
  const card = { token: TOK, mcapUsd: 30_000, ch24h: 1, lastTradeAt: 200, other: "x" };
  const tick = (o) => ({ t: B.priceKey(TOK), p: 3e-5, m: 35_000, c: 4, at: 210, ...o });
  const up = A.applyTick(card, tick({}));
  assert.deepEqual(up, { ...card, mcapUsd: 35_000, ch24h: 4, lastTradeAt: 210 });
  assert.equal(A.applyTick(card, tick({ at: 150 })), card, "an older push never undoes a fresher poll");
  assert.equal(A.applyTick(card, undefined), card);
  assert.equal(A.applyTick(card, tick({ m: 0, c: null })).mcapUsd, 30_000, "unknown figures keep the polled ones");
  const list = [card, { ...card, token: "0x9" }];
  assert.equal(A.applyTicks(list, () => undefined), list, "nothing live: the same array (no re-render)");
  assert.equal(A.applyTicks(list, (k) => (k === B.priceKey(TOK) ? tick({}) : undefined))[0].mcapUsd, 35_000);
  assert.deepEqual(A.liveFigures({ priceUsd: 2e-5, mcapUsd: 20_000 }, 200, tick({})), { priceUsd: 3e-5, mcapUsd: 35_000, live: true });
  assert.equal(A.liveFigures({ priceUsd: 2e-5, mcapUsd: 20_000 }, 300, tick({})).live, false);
});

test("server wiring: landed reads publish, one chain-wide watch of accepted blocks kicks traded tokens", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  // (2026-12-09: and only a copy computed since the last publish, never the cache's last good copy again: sn-fill-figures.test.mjs)
  assert.match(ix, /if \(chain === "starknet" && !d\.partial && d\.stats && d\.stats\.priceUsd > 0 && snFreshCopy\(st\.id, d\.at\)\) \{\n\s+publishPrice\(\{ token: st\.token, priceUsd: d\.stats\.priceUsd/);
  const snap = ix.slice(ix.indexOf("async function snapshot("));
  assert.ok(snap.indexOf("publishPrice({") > snap.indexOf("const landed = trades.filter"), "published after the landed filter");
  assert.match(ix, /if \(process\.env\.SN_SWAP_WATCH !== "off" && !process\.env\.NODE_TEST_CONTEXT\) startSwapWatch\(__snWatchHooks\);/, "(never in tests: no chain reads)");
  assert.match(ix, /capSet\(snActive, id, now, 512\);[\s\S]{0,400}?s\.nextAt\.set\(id, 0\);/);
  // the watch's own ingest publishes only trades of landed receipts (market.ts landedTradesOf)
  assert.match(ix, /const trades = await landedTradesOf\(/);
  const w = read("lib/server/starknet/swapWatch.ts");
  assert.match(w, /to_block: \{ block_number: hi \}/, "accepted blocks only (never pre_confirmed)");
  assert.doesNotMatch(w, /pre_confirmed/);
  assert.match(w, /const WATCH_MS = 1_000;/);
  assert.match(w, /if \(s\.busy\) return;/, "one read at a time");
});

test("stream: one fan-out, caps, ?once=1 fallback coalesced; the client pauses when hidden and polls 5 s when the stream drops", () => {
  const r = read("app/api/starknet/prices/stream/route.ts");
  assert.match(r, /detach = subscribePrices\(/);
  assert.match(r, /const MAX_PER_IP = 8;/);
  assert.match(r, /coalesced\(`snprices:\$\{key\}`, 1_000,/);
  assert.doesNotMatch(r, /snRpc|snCall|fetch\(/, "no upstream read per connection");
  const c = read("lib/client/snLivePrices.ts");
  assert.match(c, /const POLL_MS = 5_000;/);
  assert.match(c, /document\.addEventListener\("visibilitychange", \(\) => \{ if \(visible\(\)\) \{ S\.fails = 0; sync\(\); \} else \{ stopAll\(\); clearFlashes\(\); \} \}\);/);
  assert.match(c, /if \(prev && prev\.at > x\.at\) continue; \/\/ never older over newer/);
  for (const f of ["components/starknet/MarketGrid.tsx", "components/starknet/StarkpadTrendingBar.tsx", "app/(site)/terminal/[address]/page.tsx"]) assert.match(read(f), /useSnLivePrices\(/, f);
  assert.match(read("components/starknet/MarketGrid.tsx"), /const flashes = useFlashes\(enrichedLive\);/, "a pushed rise / fall flashes the card");
});
