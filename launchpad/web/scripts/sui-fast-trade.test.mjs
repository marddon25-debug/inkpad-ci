import { test } from "node:test";
import assert from "node:assert/strict";
import { suiOptimisticRow, freshPrepared, PREPARED_MAX_AGE_MS } from "../lib/sui/fastTrade.ts";

const R = { vN: 350_000_000_000n, vT: 1_073_000_000_000_000n };

test("buy row: post-trade spot from reserves, paid includes fees", () => {
  const r = suiOptimisticRow(R, { side: "buy", suiIn: 990_000_000n, fee: 10_000_000n, tokens: 3_000_000_000_000n }, 6, 9, "0xa", "D1", 1_700_000_000_000);
  assert.equal(r.side, "buy");
  assert.equal(r.time, 1_700_000_000);
  assert.equal(r.baseAmount, 1);
  assert.equal(r.tokenAmount, 3_000_000);
  const spot = (350.99) / (1_073_000_000 - 3_000_000);
  assert.ok(Math.abs(r.priceBase - spot) / spot < 1e-12);
  assert.equal(r.txHash, "D1");
});

test("sell row: reserves pay out the seller's SUI plus fees", () => {
  const r = suiOptimisticRow(R, { side: "sell", fee: 5_000_000n, appFee: 1_000_000n, tokens: 1_000_000_000_000n, suiOut: 494_000_000n }, 6, 9, "0xb", "D2");
  assert.equal(r.baseAmount, 0.494);
  const spot = (350 - 0.5) / (1_073_000_000 + 1_000_000);
  assert.ok(Math.abs(r.priceBase - spot) / spot < 1e-12);
});

test("no row for an empty fill or impossible reserves", () => {
  assert.equal(suiOptimisticRow(R, { side: "buy", suiIn: 1n, fee: 0n, tokens: 0n }, 6, 9, "x", "d"), null);
  assert.equal(suiOptimisticRow({ vN: 1n, vT: 10n }, { side: "sell", fee: 0n, tokens: 1n, suiOut: 5n }, 6, 9, "x", "d"), null);
});

test("a prepared tx is reused only for the same inputs while young", () => {
  const p = { key: "k", at: 1000, value: 42 };
  assert.equal(freshPrepared(p, "k", 1000 + PREPARED_MAX_AGE_MS - 1), 42);
  assert.equal(freshPrepared(p, "k", 1000 + PREPARED_MAX_AGE_MS), null);
  assert.equal(freshPrepared(p, "other", 1001), null);
  assert.equal(freshPrepared(null, "k"), null);
});

import { recipientsOf } from "../lib/sui/insiders.ts";
test("insiders: wallets that received the token in a creator tx, not the sender or other coins", () => {
  const coin = "0xabc::t::T";
  const r = { transaction: { sender: { address: "0x0C" }, effects: { balanceChanges: { nodes: [
    { owner: { address: "0x0c" }, coinType: { repr: coin }, amount: "5" },
    { owner: { address: "0x00b1" }, coinType: { repr: "0x0abc::t::T" }, amount: "7" },
    { owner: { address: "0xb2" }, coinType: { repr: coin }, amount: "-3" },
    { owner: { address: "0xb3" }, coinType: { repr: "0x2::sui::SUI" }, amount: "9" },
  ] } } } };
  assert.deepEqual(recipientsOf(r, coin), ["0xb1"]);
});
