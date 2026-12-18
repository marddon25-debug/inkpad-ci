// Starknet tape double count (2026-12-12): STARKPerps tx 0x5d7a7c36… was ONE buy of ~$105 that the terminal showed
// as 11 rows (~$210): the launch read's 10 per-Swapped-event rows (lib/server/starknet/tape.ts, no `pool`) stored
// beside the market read's one summed row (lib/server/starknet/market.ts tradesOf, with `pool`). The amounts below are
// the live route's rows for that tx, verbatim. lib/tapeLegs.ts dropLegCopies / oneRowPerSwap / mergeTxLegs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const L = await import("../lib/tapeLegs.ts");
const P = await import("../lib/starknet/holderPnl.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const TX = "0x5d7a7c36a9257c2e1ad695115757cb49324ce95399948500911854952468485";
const TRADER = "0x018d8a65fc3749fa6f4988a96c0198bc437c6b9b0490c85b3575e1dc13570e38";
const POOL = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d:0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd:10208471007628153903901238222953046342:58269:0x7e";
const T = 1797059325;
// [tokenAmount, quoteAmount (STRK), valueUsd, priceUsd]
const LEGS = [
  [102619.87243830229, 82.55290531252817, 3.297740908519563, 3.213549997835214e-05],
  [12794.810148777704, 10.301403686005182, 0.41151017304484905, 3.216227269180394e-05],
  [1598.9976215147667, 1.287537771200703, 0.05143327134615449, 3.216594612406652e-05],
  [1600.0425712913072, 1.2883663911624779, 0.05146637222776751, 3.216562680968657e-05],
  [205074.38876364238, 164.81546839798852, 6.583883516094448, 3.210485500304319e-05],
  [25598.03237083565, 20.60712509865562, 0.8231928263159961, 3.215844149231861e-05],
  [2897776.0163514693, 2306.7062890158945, 92.14599612731794, 3.179886768589419e-05],
  [3198.2419185864087, 2.5752102598905164, 0.10287192425184646, 3.2165147875153496e-05],
  [50915.18073320509, 40.97840189072003, 1.6369642203285932, 3.215080839850624e-05],
  [6407.391072477892, 5.15904919806873, 0.20608853831525156, 3.2164189134713166e-05],
];
const AGG = { time: T, side: "buy", priceUsd: 3.174764698314687e-05, tokenAmount: 3307582.9739901028, quoteAmount: 2636.2717570221143, valueUsd: 105.00797662570486, trader: TRADER, txHash: TX, pool: POOL, priceAfterUsd: 3.1111300316942166e-05 };
const legRows = (side = "buy", tx = TX) => LEGS.map(([tokenAmount, quoteAmount, valueUsd, priceUsd]) => ({ time: T, side, priceUsd, tokenAmount, quoteAmount, valueUsd, trader: TRADER, txHash: tx }));
const other = { time: T - 60, side: "buy", priceUsd: 3e-5, tokenAmount: 1000, quoteAmount: 0.8, valueUsd: 0.03, trader: "0xb", txHash: "0x99", pool: POOL };

test("the live shape: 10 legs + 1 aggregate -> ONE row, tokens 3,307,582, quote ~2,636.3-2,636.4 STRK, ~$105", () => {
  // the store's order on the live route: legs and the aggregate interleaved
  const rows = [other, ...legRows().slice(0, 8), AGG, ...legRows().slice(8)];
  const out = L.oneRowPerSwap(rows);
  const mine = out.filter((t) => t.txHash === TX);
  assert.equal(mine.length, 1);
  const [r] = mine;
  assert.equal(Math.floor(r.tokenAmount), 3_307_582);
  assert.ok(Math.abs(r.quoteAmount - 2636.4) < 0.15, `quote ${r.quoteAmount}`);
  assert.ok(Math.abs(r.valueUsd - 105.008) < 0.01, `usd ${r.valueUsd}`);
  assert.equal(r.priceAfterUsd, AGG.priceAfterUsd, "the kept row carries the pool's after-price the chart draws from");
  assert.ok(Math.abs(r.priceUsd - r.valueUsd / r.tokenAmount) < 1e-12, "effective price = USD / tokens");
  assert.deepEqual(out.filter((t) => t.txHash !== TX), [other], "other txs untouched");
  // the legs alone add up to the same swap (they are a copy, never extra volume)
  const s = legRows().reduce((a, t) => ({ tok: a.tok + t.tokenAmount, q: a.q + t.quoteAmount, v: a.v + t.valueUsd }), { tok: 0, q: 0, v: 0 });
  assert.equal(Math.floor(s.tok), 3_307_582);
  assert.ok(Math.abs(s.q - AGG.quoteAmount) < 1e-3, `legs ${s.q} STRK`);
  // (USD 105.31 vs 105.01: the launch read prices STRK at today's quote, the market read at the trade's hour)
  assert.ok(Math.abs(s.v / AGG.valueUsd - 1) < 0.01, `legs ${s.v} USD`);
});

test("the list (mergeTxLegs), big buys and flashes never add the legs to the aggregate", () => {
  const rows = [...legRows(), AGG];
  const merged = L.mergeTxLegs(rows);
  assert.equal(merged.length, 1);
  assert.ok(Math.abs(merged[0].valueUsd - 105.008) < 0.01, `list row ${merged[0].valueUsd}`);
  assert.equal(L.tapeRows(rows, 60).length, 1);
});

test("a sell routed the same way: one row", () => {
  const legs = legRows("sell");
  const agg = { ...AGG, side: "sell" };
  const out = L.oneRowPerSwap([...legs, agg]);
  assert.equal(out.length, 1);
  assert.equal(out[0].side, "sell");
  assert.equal(Math.floor(out[0].tokenAmount), 3_307_582);
});

test("a buy and a sell in one tx are kept apart (per side)", () => {
  const out = L.oneRowPerSwap([...legRows("buy"), AGG, ...legRows("sell")]);
  assert.equal(out.filter((t) => t.side === "buy").length, 1);
  const sells = out.filter((t) => t.side === "sell");
  assert.equal(sells.length, 1, "pool-less sell legs (no tagged sell row) merge into one");
  assert.equal(Math.floor(sells[0].tokenAmount), 3_307_582);
});

test("old stored per-event legs with no aggregate: merged into one row per swap, effective price", () => {
  const out = L.oneRowPerSwap(legRows());
  assert.equal(out.length, 1);
  const [r] = out;
  assert.equal(Math.floor(r.tokenAmount), 3_307_582);
  assert.ok(Math.abs(r.quoteAmount - AGG.quoteAmount) < 1e-3);
  assert.ok(Math.abs(r.priceUsd - r.valueUsd / r.tokenAmount) < 1e-15);
  assert.ok(!("pool" in r));
});

test("a copy of the same leg (two reads) counts once; rows without a tx are never grouped", () => {
  const [a] = legRows();
  assert.equal(L.oneRowPerSwap([a, { ...a }]).length, 1);
  assert.equal(L.oneRowPerSwap([a, { ...a }])[0].tokenAmount, a.tokenAmount);
  const noTx = [{ ...a, txHash: "" }, { ...a, txHash: "", tokenAmount: 5 }, { ...AGG, txHash: "" }];
  assert.equal(L.oneRowPerSwap(noTx).length, 3);
  assert.equal(L.dropLegCopies(noTx).length, 3);
});

test("hash spellings: a padded and an unpadded hash are one tx", () => {
  const legs = legRows("buy", "0x" + TX.slice(2).toUpperCase());
  assert.equal(L.oneRowPerSwap([...legs, AGG]).length, 1);
});

test("two pool-tagged rows (two quote assets) are both kept: only pool-less copies drop", () => {
  const usdc = { ...AGG, quoteAmount: 10, valueUsd: 10, tokenAmount: 300_000, pool: "0xusdc:0x05024cc1:0x1:0x2:0x0" };
  const out = L.oneRowPerSwap([...legRows(), AGG, usdc]);
  assert.equal(out.length, 2);
  assert.ok(out.every((t) => t.pool));
});

test("holders P&L over the deduped tape: the wallet paid ~$105, not ~$210", () => {
  const books = P.pnlBooks(L.oneRowPerSwap([...legRows(), AGG]), (a) => a.toLowerCase());
  const b = books.get(TRADER);
  assert.equal(b.trades, 1);
  assert.ok(Math.abs(b.basisUsd - 105.008) < 0.01, `basis ${b.basisUsd}`);
  assert.equal(Math.floor(b.bought), 3_307_582);
});

test("wiring: every Starknet stored-tape read, the volume windows and the launch read dedupe", () => {
  const ix = read("lib/server/tradeIndexer.ts");
  const guard = ix.slice(ix.indexOf("function snGuard"), ix.indexOf("function termTrades"));
  assert.match(guard, /oneRowPerSwap\(/, "snGuard (tape, Load more, live poll, candles, big buys, recent swaps)");
  assert.match(read("lib/server/terminal.ts"), /dropLegCopies\(tr\.filter/, "windowStats volume");
  const tape = read("lib/server/starknet/tape.ts");
  assert.match(tape, /const sum = new Map<"buy" \| "sell"/, "launchMarket: one row per tx + side");
});
