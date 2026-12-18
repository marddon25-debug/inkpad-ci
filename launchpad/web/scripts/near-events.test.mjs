#!/usr/bin/env node
// lib/near/events.ts: NEP-297 parsing of the market's trade events (the exact JSON events.rs
// emits), the FastNEAR history walk (pagination, 20-hash batches, receipts of the token only),
// the ring fallback merge, the wire format and candles.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ev = await import("../lib/near/events.ts");

const TOKEN = "pepe.pad-near-r2.testnet";
// Byte-for-byte the shape events.rs builds (Obj::new().s/.n/.u/.b in that order).
const tradeLog = (o) => `EVENT_JSON:{"standard":"pad","version":"1.0.0","event":"trade","data":[{"token":"${o.token ?? TOKEN}","seq":${o.seq},"ts_ms":${o.ts},"trader":"${o.trader ?? "alice.testnet"}","is_buy":${o.buy ?? true},"near":"${o.near}","tokens":"${o.tokens}","fee":"${o.fee ?? "0"}","premium":"${o.premium ?? "0"}","v_n":"${o.vN}","v_t":"${o.vT}","real_n":"0","real_t":"0","sold_out":${o.soldOut ?? false}}]}`;

test("parseEventLogs: only well-formed EVENT_JSON lines", () => {
  const logs = [
    'EVENT_JSON:{"standard":"nep141","version":"1.0.0","event":"ft_transfer","data":[{"old_owner_id":"a","new_owner_id":"b","amount":"1"}]}',
    "plain log",
    "EVENT_JSON:{not json",
    'EVENT_JSON:{"standard":"pad","event":"launch","data":[{}]}',
    tradeLog({ seq: 0, ts: 1000, near: "10", tokens: "5", vN: "1010", vT: "995" }),
  ];
  const out = ev.parseEventLogs(logs);
  assert.deepEqual(out.map((e) => `${e.standard}/${e.event}`), ["nep141/ft_transfer", "pad/launch", "pad/trade"]);
  assert.deepEqual(ev.parseEventLogs(undefined), []);
});

test("tradesFromLogs: typed BigInt trades of this token only; malformed rows dropped", () => {
  const logs = [
    tradeLog({ seq: 3, ts: 5000, near: "1000000000000000000000000", tokens: "123", fee: "10", premium: "2", vN: "2000000000000000000000000", vT: "1000000000000000", soldOut: true }),
    tradeLog({ seq: 4, ts: 5001, near: "1", tokens: "1", vN: "1", vT: "1", token: "other.pad-near-r2.testnet" }),
    tradeLog({ seq: 5, ts: 5002, near: "-1", tokens: "1", vN: "1", vT: "1" }),
    tradeLog({ seq: 6, ts: 5003, near: "1", tokens: "1", vN: "1", vT: "0" }),
  ];
  const t = ev.tradesFromLogs(logs, TOKEN, "HASH");
  assert.equal(t.length, 1);
  assert.deepEqual(t[0], {
    token: TOKEN, seq: 3, tsMs: 5000, trader: "alice.testnet", isBuy: true, near: 10n ** 24n, tokens: 123n, fee: 10n, premium: 2n,
    vN: 2n * 10n ** 24n, vT: 10n ** 15n, soldOut: true, txHash: "HASH",
  });
  assert.equal(ev.tradeNearGross(t[0]), 10n ** 24n + 12n);
  assert.equal(ev.tradeNearGross({ ...t[0], isBuy: false }), 10n ** 24n - 10n);
  assert.equal(ev.tradePrice(t[0]), 2e-9); // 2 NEAR / 1e9 tokens
});

test("ring fallback + merge: one row per seq, indexer first, ascending", () => {
  const ring = [{ seq: 2, ts_ms: 30, trader: "b.testnet", is_buy: false, near: "5", tokens: "7", fee: "1", v_n: "100", v_t: "50" },
    { seq: 1, ts_ms: 20, trader: "a.testnet", is_buy: true, near: "9", tokens: "3", fee: "1", v_n: "105", v_t: "48" }];
  const fromRing = ev.tradesFromRing(TOKEN, ring);
  const indexed = ev.tradesFromLogs([tradeLog({ seq: 1, ts: 20, near: "9", tokens: "3", vN: "105", vT: "48", premium: "4" })], TOKEN, "H1");
  const m = ev.mergeTrades(indexed, fromRing);
  assert.deepEqual(m.map((t) => t.seq), [1, 2]);
  assert.equal(m[0].txHash, "H1");
  assert.equal(m[0].premium, 4n);
});

test("wire format round-trips and rejects junk", () => {
  const [t] = ev.tradesFromLogs([tradeLog({ seq: 9, ts: 99, near: "123456789012345678901234567", tokens: "1", vN: "7", vT: "3" })], TOKEN, "X");
  assert.deepEqual(ev.tradeFromJson(JSON.parse(JSON.stringify(ev.tradeToJson(t)))), t);
  assert.equal(ev.tradeFromJson({ ...ev.tradeToJson(t), near: 5 }), null);
  assert.equal(ev.tradeFromJson({ ...ev.tradeToJson(t), vT: "0" }), null);
  assert.equal(ev.tradeFromJson(null), null);
});

test("candles: per-trade bars open at the previous close; buckets aggregate OHLCV", () => {
  const mk = (seq, ts, vN) => ev.tradesFromLogs([tradeLog({ seq, ts, near: "1000000000000000000000000", tokens: "1", vN: String(vN), vT: "1000000000000000" })], TOKEN)[0];
  const ONE = 10n ** 24n;
  const trades = [mk(1, 61_000, 3n * ONE), mk(0, 60_000, 2n * ONE), mk(2, 61_000, ONE), mk(3, 200_000, 4n * ONE)];
  const per = ev.tradeCandles(trades, 1e-9);
  assert.deepEqual(per.map((c) => c.time), [60, 61, 62, 200]); // equal seconds nudged forward
  const near = (a, b) => assert.ok(Math.abs(a - b) <= Math.abs(b) * 1e-12, `${a} vs ${b}`);
  const want = [[1e-9, 2e-9], [2e-9, 3e-9], [3e-9, 1e-9], [1e-9, 4e-9]];
  per.forEach((c, i) => { near(c.open, want[i][0]); near(c.close, want[i][1]); });
  for (let i = 1; i < per.length; i++) assert.equal(per[i].open, per[i - 1].close); // exact continuity
  assert.equal(per[0].volume, 1);
  const b = ev.bucketCandles(trades, 60, 1e-9);
  assert.deepEqual(b.map((c) => c.time), [60, 180]);
  [[b[0].open, 1e-9], [b[0].high, 3e-9], [b[0].low, 1e-9], [b[0].close, 1e-9], [b[1].open, 1e-9], [b[1].close, 4e-9]].forEach(([a, w]) => near(a, w));
  assert.equal(b[0].volume, 3);
  assert.equal(b[1].open, b[0].close);
  assert.throws(() => ev.bucketCandles(trades, 0));
});

test("fetchTradeHistory: pages, 20-hash batches, receipts executed by the token only", async () => {
  const hashes = Array.from({ length: 45 }, (_, i) => `h${i}`);
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push([String(url), body]);
    if (String(url).endsWith("/v0/account")) {
      const page = body.resume_token ? hashes.slice(30) : hashes.slice(0, 30);
      return new Response(JSON.stringify({ account_txs: page.map((h) => ({ transaction_hash: h, tx_block_height: 1, tx_block_timestamp: "1", is_success: h !== "h7" })), resume_token: body.resume_token ? null : "R1" }));
    }
    assert.ok(body.tx_hashes.length <= 20);
    return new Response(JSON.stringify({
      transactions: body.tx_hashes.map((h) => ({
        transaction: { hash: h },
        receipts: [
          { execution_outcome: { outcome: { executor_id: TOKEN, logs: [tradeLog({ seq: Number(h.slice(1)), ts: 1000 + Number(h.slice(1)), near: "1", tokens: "1", vN: "1", vT: "1" })] } } },
          { execution_outcome: { outcome: { executor_id: "wrap.testnet", logs: [tradeLog({ seq: 999, ts: 1, near: "1", tokens: "1", vN: "1", vT: "1" })] } } },
        ],
      })),
    }));
  };
  try {
    const r = await ev.fetchTradeHistory({ txApi: "https://tx.test.fastnear.com" }, TOKEN);
    assert.equal(r.complete, true);
    assert.equal(r.trades.length, 44); // h7 failed; wrap.testnet's receipt ignored
    assert.deepEqual(r.trades.slice(0, 3).map((t) => t.seq), [0, 1, 2]);
    assert.equal(r.trades[0].txHash, "h0");
    const batches = calls.filter(([u]) => u.endsWith("/v0/transactions"));
    assert.equal(batches.length, 3);
    assert.equal(calls[1][1].resume_token, "R1");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("fetchTradeHistory throws when the indexer refuses (callers fall back to the ring)", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("rate limited", { status: 429 });
  try {
    await assert.rejects(ev.fetchTradeHistory({ txApi: "https://tx.test.fastnear.com" }, TOKEN), /HTTP 429/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
