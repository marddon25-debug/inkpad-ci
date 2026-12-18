#!/usr/bin/env node
// THE TRADE STORE AND ITS DECODER (lib/server/tradeStore.ts, lib/server/tradeDecode.ts,
// lib/tradeHistory.ts): what the trade routes answer from.
//
//   - rows dedupe by tx + log index; an indexer API's row (no log index) never doubles a chain row,
//     and the chain's row replaces it when it lands later;
//   - reads come back oldest first, bounded, from `since` / a block;
//   - a stream whose history is not whole is never handed to getTrades as the tape, and never
//     labelled as complete ("untested is not clean");
//   - the one decoder reads curve, v2, v3 (both orientations) and v4 swaps into the same shape.
//
// Offline: a temporary SQLite file, no node, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, pad } from "viem";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    return next(specifier, context);
  },
});
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const dir = mkdtempSync(path.join(os.tmpdir(), "trade-store-"));
process.env.TRADE_STORE_PATH = path.join(dir, "trades.sqlite");
const S = await import("../lib/server/tradeStore.ts");
const D = await import("../lib/server/tradeDecode.ts");
const H = await import("../lib/tradeHistory.ts");
test.after(() => rmSync(dir, { recursive: true, force: true }));

const TX = (n) => `0x${n.toString(16).padStart(64, "0")}`;
const raw = (n, over = {}) => ({ time: 1_000 + n, block: 100 + n, li: n % 3, tx: TX(n), side: n % 2 ? "sell" : "buy", tokenAmount: 10 + n, quoteAmount: 1 + n, priceQuote: (1 + n) / (10 + n), trader: "0x0000000000000000000000000000000000000001", venue: "pool", ...over });
const row = (r) => ({ tx: r.tx, li: r.li, side: r.side, t: r.time, b: r.block, amt: String(r.tokenAmount), j: r });

test("the store opens and appends are deduped by tx + log index", () => {
  assert.equal(S.storeReady(), true, S.storeInfo().err);
  const st = S.ensureStream("evm", "arc-mainnet", "0xaaaa000000000000000000000000000000000001");
  const rows = [raw(1), raw(2), raw(3)].map(row);
  assert.equal(S.appendTrades(st.id, rows), 3);
  assert.equal(S.appendTrades(st.id, rows), 0, "the same logs again add nothing");
  // two swaps in ONE transaction (a bundle) are two trades: different log indexes
  assert.equal(S.appendTrades(st.id, [row(raw(4, { tx: TX(9), li: 5 })), row(raw(4, { tx: TX(9), li: 6 }))]), 2);
  assert.equal(S.countTrades(st.id), 5);
});

test("an indexer's row never doubles the chain's, and the chain's replaces it", () => {
  const st = S.ensureStream("evm", "arc-mainnet", "0xaaaa000000000000000000000000000000000002");
  const chain = raw(1);
  const api = { ...raw(1), li: -1, priceQuote: 0.5 };
  // chain first, then the API's copy of the same swap: dropped
  S.appendTrades(st.id, [row(chain)]);
  assert.equal(S.appendTrades(st.id, [row(api)]), 0);
  // API first (a recent page), then the chain's exact row: replaced, not added beside it
  const st2 = S.ensureStream("evm", "arc-mainnet", "0xaaaa000000000000000000000000000000000003");
  S.appendTrades(st2.id, [row(api)]);
  assert.equal(S.countTrades(st2.id), 1);
  S.appendTrades(st2.id, [row(chain)]);
  assert.equal(S.countTrades(st2.id), 1);
  assert.equal(S.readTrades(st2.id)[0].li, chain.li, "the chain's row is the one kept");
});

test("reads come back oldest first, newest N, from a time or a block", () => {
  const st = S.ensureStream("evm", "bsc-mainnet", "0xaaaa000000000000000000000000000000000004");
  S.appendTrades(st.id, Array.from({ length: 50 }, (_, i) => row(raw(i))));
  const all = S.readTrades(st.id);
  assert.equal(all.length, 50);
  assert.ok(all.every((t, i) => i === 0 || t.time >= all[i - 1].time), "ascending");
  const last5 = S.readTrades(st.id, { limit: 5 });
  assert.deepEqual(last5.map((t) => t.time), [1045, 1046, 1047, 1048, 1049], "the NEWEST five, oldest first");
  assert.deepEqual(S.readTrades(st.id, { since: 1047 }).map((t) => t.time), [1047, 1048, 1049]);
  assert.deepEqual(S.readTrades(st.id, { fromBlock: 148 }).map((t) => t.block), [148, 149]);
  assert.equal(S.oldestTradeTime(st.id), 1000);
});

test("getTrades only gets the store's tape when the whole history is there", () => {
  const token = "0xaaaa000000000000000000000000000000000005";
  const st = S.ensureStream("evm", "monad-mainnet", token);
  S.appendTrades(st.id, [row(raw(1)), row(raw(2))]);
  assert.equal(S.storedEvmTape("monad-mainnet", token), null, "no source resolved yet");
  st.legs = JSON.stringify({ mode: "logs", legs: [], at: 0, ours: true });
  st.complete = false;
  S.putStream(st);
  assert.equal(S.storedEvmTape("monad-mainnet", token), null, "still backfilling: the caller keeps its own read");
  const partial = S.storedEvmRows("monad-mainnet", token);
  assert.equal(partial.complete, false);
  assert.equal(partial.trades.length, 2);
  st.complete = true;
  S.putStream(st);
  const tape = S.storedEvmTape("monad-mainnet", token);
  assert.equal(tape.length, 2);
  assert.deepEqual(Object.keys(tape[0]).sort(), ["baseAmount", "priceBase", "side", "time", "tokenAmount", "trader", "txHash", "venue"]);
  st.truncated = true;
  S.putStream(st);
  assert.equal(S.storedEvmTape("monad-mainnet", token), null, "a capped history is not the whole history");
});

test("coverage is never labelled whole while it is not", () => {
  const st = S.ensureStream("evm", "arc-mainnet", "0xaaaa000000000000000000000000000000000006");
  st.progress = 0.999;
  st.complete = false;
  const h = S.historyOf(st, "full");
  assert.equal(h.complete, false);
  assert.equal(H.historyLabel(h, true)?.text, "Syncing (99%)", "99.9% read is not 100%");
  assert.equal(H.historyLabel({ ...h, progress: 0 }, true)?.text, "Syncing (0%)");
  assert.equal(H.historyLabel({ ...h, complete: true, progress: 1 }, false), null, "whole history: no chip");
  assert.match(H.historyLabel({ ...h, scope: "recent", syncedAt: 1, since: 1_700_000_000 }, false)?.text ?? "", /^Recent trades/);
  assert.equal(H.historyLabel({ ...h, scope: "recent", syncedAt: 0 }, true)?.text, "Syncing…");
  assert.match(H.historyLabel({ ...h, complete: true, truncated: true, since: 1_700_000_000 }, false)?.text ?? "", /^Newest trades/);
  st.truncated = true;
  assert.equal(S.historyOf(st, "full").complete, false);
});

test("snapshots round-trip", () => {
  S.snapPut("term|starknet|0x1", { info: { name: "X" } });
  assert.equal(S.snapGet("term|starknet|0x1").v.info.name, "X");
});

// ── the decoder ─────────────────────────────────────────────────────────────────────────────
const POOL = "0x00000000000000000000000000000000000000b0";
const PAD = "0x00000000000000000000000000000000000000c0";
const PM = "0x00000000000000000000000000000000000000d0";
const TOKEN = "0x00000000000000000000000000000000000000e0";
const ID = `0x${"ab".repeat(32)}`;
const USER = "0x00000000000000000000000000000000000000f1";
const V3 = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");
const V2 = parseAbiItem("event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)");
const V4 = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");
const CURVE = parseAbiItem("event CurveTrade(address indexed token, address indexed trader, bool isBuy, uint256 baseAmount, uint256 tokenAmount, uint256 virtualBase, uint256 virtualToken, uint256 tokensSold, uint64 timestamp)");
const log = (address, ev, args, data, li = 0) => ({ address, topics: encodeEventTopics({ abi: [ev], eventName: ev.name, args }), data, blockNumber: "0x64", transactionHash: TX(77), logIndex: `0x${li.toString(16)}` });
const Q96 = 2n ** 96n;
// price 2.0 quote (6 dp) per token (18 dp), raw token1/token0 = 2e6/1e18 when the token is token0
const sqrtFor = (rawRatio) => BigInt(Math.floor(Math.sqrt(rawRatio) * Number(Q96)));

test("v3: the pool paying the token out is a buy, either orientation, priced from sqrtPrice", () => {
  const leg0 = { kind: "pool", addr: POOL, t0: true, tdec: 18, qdec: 6 };
  const routes0 = new Map([[D.routeKey(POOL, ""), [{ st: "s", leg: leg0 }]]]);
  // token is token0: pool pays 5 tokens out (amount0 = -5e18), receives 10 USDC (amount1 = +10e6)
  const sq = sqrtFor(2e6 / 1e18);
  const data = encodeAbiParameters([{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }], [-5n * 10n ** 18n, 10n * 10n ** 6n, sq, 1n, 0]);
  const [b] = D.decodeLogs([log(POOL, V3, { sender: USER, recipient: USER }, data, 7)], routes0);
  assert.equal(b.raw.side, "buy");
  assert.equal(b.raw.tokenAmount, 5);
  assert.equal(b.raw.quoteAmount, 10);
  assert.equal(b.raw.li, 7);
  assert.ok(Math.abs(b.raw.priceQuote - 2) < 1e-6, String(b.raw.priceQuote));
  assert.equal(b.needFrom, false, "a buy's recipient is the trader");
  // token is token1: the same economic sell (pool receives tokens)
  const leg1 = { ...leg0, t0: false };
  const routes1 = new Map([[D.routeKey(POOL, ""), [{ st: "s", leg: leg1 }]]]);
  const sq1 = sqrtFor(1e18 / 2e6); // token1 per token0 = token per quote
  const data1 = encodeAbiParameters([{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }], [-10n * 10n ** 6n, 5n * 10n ** 18n, sq1, 1n, 0]);
  const [s] = D.decodeLogs([log(POOL, V3, { sender: USER, recipient: USER }, data1)], routes1);
  assert.equal(s.raw.side, "sell");
  assert.equal(s.raw.tokenAmount, 5);
  assert.ok(Math.abs(s.raw.priceQuote - 2) < 1e-6, String(s.raw.priceQuote));
  assert.equal(s.needFrom, true, "a sell's recipient is the router: the sender is read from the tx");
});

test("v2: in/out legs net into a side and an execution price", () => {
  const leg = { kind: "pool", addr: POOL, t0: false, tdec: 18, qdec: 18 };
  const routes = new Map([[D.routeKey(POOL, ""), [{ st: "s", leg }]]]);
  // token is token1: 3 quote in (amount0In), 6 tokens out (amount1Out) -> buy at 0.5
  const data = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [3n * 10n ** 18n, 0n, 0n, 6n * 10n ** 18n]);
  const [t] = D.decodeLogs([log(POOL, V2, { sender: USER, to: USER }, data)], routes);
  assert.equal(t.raw.side, "buy");
  assert.equal(t.raw.tokenAmount, 6);
  assert.equal(t.raw.priceQuote, 0.5);
});

test("v4: the swapper's deltas - receiving the token is a buy; only this pool id is read", () => {
  const leg = { kind: "v4", addr: PM, id: ID, t0: false, tdec: 18, qdec: 18 };
  const routes = new Map([[D.routeKey(PM, ID), [{ st: "s", leg }]]]);
  const data = encodeAbiParameters([{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }], [-4n * 10n ** 18n, 8n * 10n ** 18n, sqrtFor(2), 1n, 0, 3000]);
  const [t] = D.decodeLogs([log(PM, V4, { id: ID, sender: USER }, data)], routes);
  assert.equal(t.raw.side, "buy");
  assert.equal(t.raw.tokenAmount, 8);
  assert.equal(t.raw.quoteAmount, 4);
  const other = D.decodeLogs([log(PM, V4, { id: `0x${"cd".repeat(32)}`, sender: USER }, data)], routes);
  assert.equal(other.length, 0, "another pool on the same manager is not this token's");
});

test("curve: the pad's CurveTrade for this token only, priced from the virtual reserves", () => {
  const leg = { kind: "curve", addr: PAD, t0: false, tdec: 18, qdec: 18 };
  const routes = new Map([[D.routeKey(PAD, TOKEN), [{ st: "s", leg }]]]);
  const data = encodeAbiParameters(
    [{ type: "bool" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint64" }],
    [false, 2n * 10n ** 18n, 100n * 10n ** 18n, 30n * 10n ** 18n, 1000n * 10n ** 18n, 0n, 1_760_000_000n],
  );
  const [t] = D.decodeLogs([log(PAD, CURVE, { token: TOKEN, trader: USER }, data)], routes);
  assert.equal(t.raw.side, "sell");
  assert.equal(t.raw.time, 1_760_000_000, "the event's own timestamp");
  assert.equal(t.raw.venue, "curve");
  assert.ok(Math.abs(t.raw.priceQuote - 0.03) < 1e-12);
  const other = D.decodeLogs([log(PAD, CURVE, { token: pad("0x01", { size: 20 }), trader: USER }, data)], routes);
  assert.equal(other.length, 0, "another launch's curve trade");
});

test("Load more: older pages by cursor (time + tx), indexed, whole transactions, no duplicates, to the very first trade", () => {
  const st = S.ensureStream("term", "starknet", "0x7e57" + "0".repeat(59) + "1");
  // 1,000 trades, some transactions with two legs at the same second (multi-pool swaps), a few shared seconds
  const rows = [];
  for (let n = 0; n < 1000; n++) {
    const t = 10_000 + Math.floor(n / 2);
    const tx = TX(5000 + n);
    rows.push({ tx, li: -1, side: "buy", t, b: 0, amt: `${n}`, j: { time: t, txHash: tx, side: "buy", tokenAmount: n, n } });
    if (n % 7 === 0) rows.push({ tx, li: -1, side: "buy", t, b: 0, amt: `${n}.5`, j: { time: t, txHash: tx, side: "buy", tokenAmount: n + 0.5, n, leg: 2 } });
  }
  assert.equal(S.appendTrades(st.id, rows), rows.length);
  // the first page the terminal gets: the newest 400 (oldest first)
  const first = S.readTrades(st.id, { limit: 400 });
  let cur = { t: first[0].time, tx: first[0].txHash };
  const seen = new Set(first.map((x) => `${x.txHash}:${x.tokenAmount}`));
  let pages = 0, dups = 0;
  for (;;) {
    const p = S.readTradesBefore(st.id, cur, 200);
    pages++;
    for (let i = 1; i < p.trades.length; i++) assert.ok(p.trades[i].time >= p.trades[i - 1].time, "each page oldest first");
    for (const x of p.trades) { const k = `${x.txHash}:${x.tokenAmount}`; if (seen.has(k)) dups++; seen.add(k); }
    // never ends inside a transaction: both legs of a two-leg transaction are in the same page
    const byTx = new Map();
    for (const x of p.trades) byTx.set(x.txHash, (byTx.get(x.txHash) ?? 0) + 1);
    for (const x of p.trades) if (x.n % 7 === 0) assert.equal(byTx.get(x.txHash), 2, `tx ${x.n} whole`);
    if (!p.next) break;
    assert.ok(p.next.t < cur.t || (p.next.t === cur.t && p.next.tx < cur.tx.toLowerCase()), "the cursor always moves back");
    cur = p.next;
    assert.ok(pages < 50);
  }
  assert.equal(seen.size, rows.length, "every stored trade reached, none lost at page edges");
  assert.ok(dups < pages * 3, "the re-read cursor transaction is the only overlap (the client de-duplicates it)");
  // the cursor query runs on an index (s, t, tx)
  const plan = S.__explainBefore(st.id);
  assert.match(plan, /USING INDEX trades_sttx \(s=\? AND \(t,tx\)<\(\?,\?\)\)/, plan);
  assert.doesNotMatch(plan, /TEMP B-TREE/, "no sort: the index gives the order");
});
