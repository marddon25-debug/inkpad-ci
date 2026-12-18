// Wallet P&L math (lib/pnl.ts): average cost with fees, partial sells, transfers in and out.
import assert from "node:assert/strict";
import { test } from "node:test";

const { positionFromTrades, valuePosition, pnlTotals } = await import("../lib/pnl.ts");
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ""} ${a} vs ${b}`);
const buy = (time, tokens, quote, feeQuote) => ({ time, side: "buy", tokens, quote, ...(feeQuote !== undefined ? { feeQuote } : {}) });
const sell = (time, tokens, quote, feeQuote) => ({ time, side: "sell", tokens, quote, ...(feeQuote !== undefined ? { feeQuote } : {}) });

test("buys average their cost; the entry is cost per token", () => {
  const p = positionFromTrades([buy(1, 100, 10), buy(2, 100, 30)]);
  assert.equal(p.qty, 200);
  close(p.costQuote, 40);
  close(p.avgEntryQuote, 0.2);
  assert.equal(p.firstBuyAt, 1);
  assert.equal(p.realizedQuote, 0);
});

test("a partial sell takes the average cost off proportionally and books the rest as realised", () => {
  const p = positionFromTrades([buy(1, 100, 10), buy(2, 100, 30), sell(3, 50, 25)]);
  // average 0.2/token: 50 tokens cost 10, sold for 25 -> +15
  close(p.realizedQuote, 15);
  assert.equal(p.qty, 150);
  close(p.costQuote, 30);
  close(p.avgEntryQuote, 0.2, "average cost is unchanged by a sell");
  const v = valuePosition(p, 0.5);
  close(v.valueQuote, 75);
  close(v.unrealizedQuote, 45);
  close(v.unrealizedPct, 150);
});

test("fees: a buy costs quote + fee, a sell receives quote - fee (reported or estimated from bps)", () => {
  const reported = positionFromTrades([buy(1, 100, 10, 0.1), sell(2, 100, 20, 0.2)]);
  close(reported.realizedQuote, 20 - 0.2 - 10.1);
  close(reported.feesQuote, 0.3);
  assert.equal(reported.qty, 0);
  const est = positionFromTrades([buy(1, 100, 10), sell(2, 100, 20)], 100); // 1%
  close(est.realizedQuote, 19.8 - 10.1);
});

test("selling more than the tape saw bought: the excess has no basis and books nothing", () => {
  const p = positionFromTrades([buy(1, 100, 10), sell(2, 150, 30)]);
  assert.equal(p.soldUnknownQty, 50);
  assert.ok(p.partial);
  close(p.realizedQuote, 20 - 10, "only the 100 tokens with a basis: 20 proceeds - 10 cost");
  assert.equal(p.qty, 0);
});

test("transfers in: held above the tape is valued but gets no P&L; transfers out shrink the basis", () => {
  const p = positionFromTrades([buy(1, 100, 10)]);
  const inbound = valuePosition(p, 0.2, 300); // 200 arrived by transfer
  assert.equal(inbound.unknownQty, 200);
  close(inbound.valueQuote, 60);
  close(inbound.unrealizedQuote, 10, "only the 100 bought: 20 value - 10 cost");
  assert.ok(inbound.partial);
  const outbound = valuePosition(p, 0.2, 40); // 60 left by transfer
  close(outbound.costQuote, 4);
  close(outbound.unrealizedQuote, 8 - 4);
  // nothing with a basis held: unrealised is unknown, never 0
  const gift = valuePosition(positionFromTrades([]), 0.2, 500);
  assert.equal(gift.unrealizedQuote, null);
  assert.equal(gift.unrealizedPct, null);
  close(gift.valueQuote, 100);
});

test("unknown price: value and unrealised are null, never $0; order of input does not matter", () => {
  const p = positionFromTrades([sell(3, 50, 25), buy(2, 100, 30), buy(1, 100, 10)]);
  close(p.realizedQuote, 15);
  const v = valuePosition(p, null);
  assert.equal(v.valueQuote, null);
  assert.equal(v.unrealizedQuote, null);
  // junk rows are ignored, a full exit leaves no float dust
  const q = positionFromTrades([buy(1, 0.1 + 0.2, 1), sell(2, 0.3, 2), buy(3, NaN, 1), buy(4, 5, -1)]);
  assert.equal(q.qty, 0);
  assert.equal(q.costQuote, 0);
  assert.equal(q.avgEntryQuote, null);
});

test("totals sum only rows whose USD rate read; unpriced rows are counted, never added as $0", async () => {
  const { pnlTotals } = await import("../lib/pnl.ts");
  const a = positionFromTrades([buy(1, 100, 10), sell(2, 50, 10)]); // realized 10 - 5 = +5, holds 50 @ cost 5
  const b = positionFromTrades([buy(1, 10, 1)]);
  const rows = [
    { quoteUsd: 2, pos: a, val: valuePosition(a, 0.3) }, // value 15 q, unreal 15 - 5 = 10 q
    { quoteUsd: null, pos: b, val: valuePosition(b, 1) },
  ];
  const t = pnlTotals(rows);
  close(t.valueUsd, 30);
  close(t.unrealizedUsd, 20);
  close(t.costUsd, 10);
  close(t.unrealizedPct, 200);
  close(t.realizedUsd, 10);
  assert.equal(t.unpricedRows, 1);
  assert.equal(t.open, 2);
  const none = pnlTotals([{ quoteUsd: null, pos: b, val: valuePosition(b, 1) }]);
  assert.equal(none.valueUsd, null);
  assert.equal(none.realizedUsd, null);
});

test("pnlTotals: a held position whose token price did not read is left out of Value and counted, never \"$0\" (audit 2026-11-02 BSO-1)", () => {
  const pos = { qty: 1000, costQuote: 50, realizedQuote: 0, partial: false };
  const unread = { quoteUsd: 1, pos, val: valuePosition(pos, null) };
  const lone = pnlTotals([unread]);
  assert.equal(lone.valueUsd, null);
  assert.equal(lone.unpricedRows, 1);
  const read = { quoteUsd: 1, pos, val: valuePosition(pos, 0.05) };
  const mixed = pnlTotals([read, unread]);
  assert.equal(mixed.valueUsd, 50);
  assert.equal(mixed.unpricedRows, 1);
});
