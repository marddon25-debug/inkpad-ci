// lib/tron/events.ts: TronGrid event rows (the shape measured on api.trongrid.io 2026-10-12:
// arguments by name AND index, as strings, addresses as 0x 20-byte hex) decoded against the pad
// and token ABIs, and the feed / candles / holders built from them. Paging via fingerprint.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ev = await import("../lib/tron/events.ts");
const { tronToEvm, TRON_DEAD, TRON_ZERO } = await import("../lib/tron/address.ts");
const { tronLaunchpadAbi } = await import("../lib/tron/abi/tronLaunchpad.ts");
const { priceTrx } = await import("../lib/tron/curve.ts");

const PAD = "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a";
const TOK_A = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const TOK_B = "TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY";
const ALICE = "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR";
const BOB = "TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ";
const VB = 15_000n * 1_000_000n;

function row(name, args, ts, tx = "f".repeat(64)) {
  const item = [...tronLaunchpadAbi, { type: "event", name: "Transfer", inputs: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }] }]
    .find((x) => x.type === "event" && x.name === name);
  const result = {};
  item.inputs.forEach((p, i) => {
    let v = args[p.name];
    if (p.type === "address") v = tronToEvm(v);
    else if (typeof v === "bigint" || typeof v === "number") v = String(v);
    else if (typeof v === "boolean") v = String(v);
    result[p.name] = v;
    result[String(i)] = v;
  });
  return { block_number: 1, block_timestamp: ts * 1000, contract_address: PAD, event_name: name, transaction_id: tx, result };
}

const launched = (token, ts, symbol) => row("Launched", { token, creator: ALICE, mode: 1, pool: BOB, name: `Name ${symbol}`, symbol, metadataURI: "ipfs://m", totalSupply: 10n ** 27n, timestamp: ts }, ts);
const trade = (token, isBuy, vb, vt, ts, trader = ALICE) => row("CurveTrade", { token, trader, isBuy, baseAmount: 1_000_000n, tokenAmount: 10n ** 21n, virtualBase: vb, virtualToken: vt, tokensSold: 10n ** 27n - vt, timestamp: ts }, ts);

test("decode: addresses back to T-addresses, uint8/uint64 as numbers, uint256 as bigint, bools from strings", () => {
  const l = ev.toLaunchRow(launched(TOK_A, 1_790_000_000, "AAA"));
  assert.deepEqual({ ...l }, { token: TOK_A, creator: ALICE, mode: 1, pool: BOB, name: "Name AAA", symbol: "AAA", metadataURI: "ipfs://m", timestamp: 1_790_000_000, txid: "f".repeat(64) });
  const t = ev.toCurveTradeRow(trade(TOK_A, false, VB * 2n, 5n * 10n ** 26n, 1_790_000_100, BOB));
  assert.equal(t.isBuy, false);
  assert.equal(t.trader, BOB);
  assert.equal(t.virtualBase, VB * 2n);
  assert.equal(t.priceTrx, priceTrx(VB * 2n, 5n * 10n ** 26n));
  assert.ok(Math.abs(t.priceTrx - 6e-5) < 1e-15, "30,000 TRX / 5e8 tokens");
  const g = ev.toGraduatedRow(row("Graduated", { token: TOK_A, pool: BOB, baseIntoLp: 4n * VB, tokensIntoLp: 2n * 10n ** 26n, timestamp: 9 }, 9));
  assert.equal(g.pool, BOB);
  const d = ev.toGraduationDeferred(row("GraduationDeferred", { token: TOK_A, timestamp: 9 }, 9));
  assert.equal(d.token, TOK_A);
  const cc = ev.toCurveConfiguredRow(row("CurveConfigured", { token: TOK_B, virtualBase: VB * 2n, gradTarget: VB * 8n }, 9));
  assert.equal(cc.virtualBase, VB * 2n);
  // a row of another event, or with a missing field, does not decode
  assert.equal(ev.toLaunchRow(trade(TOK_A, true, VB, 10n ** 27n, 1)), null);
  const broken = launched(TOK_A, 1, "X");
  delete broken.result.symbol; delete broken.result["5"];
  assert.equal(ev.toLaunchRow(broken), null);
});

test("feed: newest first, progress from the latest CurveTrade (virtualBase - opening), custom curves, graduation", () => {
  const launches = [launched(TOK_A, 100, "AAA"), launched(TOK_B, 200, "BBB")].map(ev.toLaunchRow);
  const configured = [ev.toCurveConfiguredRow(row("CurveConfigured", { token: TOK_B, virtualBase: VB * 2n, gradTarget: VB * 8n }, 200))];
  const trades = [
    trade(TOK_A, true, VB + 30_000n * 1_000_000n, 3n * 10n ** 26n, 150),
    trade(TOK_A, true, VB + 15_000n * 1_000_000n, 5n * 10n ** 26n, 120),
    trade(TOK_B, true, VB * 2n + 6_000n * 1_000_000n, 9n * 10n ** 26n, 210),
  ].map(ev.toCurveTradeRow);
  const feed = ev.buildFeed({ launches, configured, trades, graduated: [], defaultVirtualBase: VB });
  assert.deepEqual(feed.map((f) => f.symbol), ["BBB", "AAA"]);
  const [b, a] = feed;
  assert.equal(a.openingVirtualBase, VB);
  assert.equal(a.realBase, 30_000n * 1_000_000n, "the LATEST trade wins, not the last row");
  assert.equal(a.progressBps, 5000);
  assert.equal(a.trades, 2);
  assert.equal(b.openingVirtualBase, VB * 2n);
  assert.equal(b.gradTarget, VB * 8n);
  assert.equal(b.progressBps, 500);
  const grad = ev.buildFeed({ launches, configured, trades, graduated: [{ token: TOK_A, pool: BOB, baseIntoLp: 0n, tokensIntoLp: 0n, timestamp: 1, txid: "" }], defaultVirtualBase: VB });
  assert.equal(grad.find((f) => f.token === TOK_A).graduated, true);
  assert.equal(grad.find((f) => f.token === TOK_A).progressBps, 10000);
  const none = ev.buildFeed({ launches: [launches[0]], configured: [], trades: [], graduated: [], defaultVirtualBase: VB });
  assert.equal(none[0].progressBps, 0);
  assert.ok(Math.abs(none[0].mcapTrx - 15_000) < 1e-6);
});

test("candles: one bar per trade, close = virtualBase/virtualToken after it, open = previous close", () => {
  const rows = [
    trade(TOK_A, true, VB * 2n, 5n * 10n ** 26n, 100),
    trade(TOK_A, false, VB + VB / 2n, 6n * 10n ** 26n, 100),
    trade(TOK_A, true, VB * 3n, 4n * 10n ** 26n, 160),
  ].map(ev.toCurveTradeRow);
  const k = ev.curveCandles(ev.sortTrades(rows));
  assert.equal(k.length, 3);
  assert.equal(k[0].close, rows[0].priceTrx);
  assert.equal(k[1].open, k[0].close);
  assert.equal(k[1].close, rows[1].priceTrx);
  assert.equal(k[1].time, 101, "same-second trades are nudged to strictly ascending times");
  assert.equal(k[2].high, Math.max(k[2].open, k[2].close));
  assert.equal(k[0].volume, 1);
});

test("holders from Transfer events: zero dropped, pad/pair/dead labelled, largest first, shares of supply", () => {
  const T = (from, to, value) => ({ from, to, value, blockMs: 0, txid: "" });
  const sup = 10n ** 27n;
  const list = ev.holdersFromTransfers([
    T(TRON_ZERO, PAD, sup),
    T(PAD, ALICE, 10n ** 26n),
    T(PAD, BOB, 5n * 10n ** 25n),
    T(ALICE, TRON_DEAD, 10n ** 25n),
    T(BOB, ALICE, 5n * 10n ** 25n), // BOB sells out to ALICE -> BOB gone
  ], { [PAD]: "Bonding curve" });
  assert.deepEqual(list.map((h) => [h.address, h.balance, h.label]), [
    [PAD, sup - 15n * 10n ** 25n, "Bonding curve"],
    [ALICE, 14n * 10n ** 25n, undefined],
    [TRON_DEAD, 10n ** 25n, "Burned"],
  ]);
  assert.equal(list[1].share, 0.14);
});

test("fetchEvents: pages by fingerprint, bounded, only addresses/cursor in the URL", async () => {
  const urls = [];
  const pages = [
    { data: [launched(TOK_A, 3, "A"), launched(TOK_B, 2, "B")], success: true, meta: { fingerprint: "fp1" } },
    { data: [launched(ALICE, 1, "C")], success: true, meta: {} },
  ];
  const grid = { fullHost: "h", get: async (u) => { urls.push(u); return pages[urls.length - 1]; } };
  const r = await ev.fetchEvents(grid, PAD, "Launched", { sinceMs: 5000, limit: 2 });
  assert.equal(r.rows.length, 3);
  assert.equal(r.complete, true);
  assert.match(urls[0], new RegExp(`^/v1/contracts/${PAD}/events\\?event_name=Launched&only_confirmed=true&limit=2&order_by=block_timestamp%2Cdesc&min_block_timestamp=5000$`));
  assert.match(urls[1], /&fingerprint=fp1$/);
  const capped = await ev.fetchEvents({ fullHost: "h", get: async () => pages[0] }, PAD, "Launched", { limit: 2, maxPages: 3 });
  assert.equal(capped.complete, false);
  assert.equal(capped.rows.length, 6);
  await assert.rejects(ev.fetchEvents(grid, "not-an-address", "Launched"), /Tron contract/);
  await assert.rejects(ev.fetchEvents(grid, PAD, "Launched&x=1"), /event name/);
  await assert.rejects(ev.fetchEvents({ fullHost: "h", get: async () => ({ success: false, Error: "boom" }) }, PAD, "Launched"), /boom/);
});
