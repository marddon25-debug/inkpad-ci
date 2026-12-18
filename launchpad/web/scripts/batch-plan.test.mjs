// Wallet prompts per trade (owner 2026-11-02: "am getting 3-4 tx to sign when trying to sell or buy").
import test from "node:test";
import assert from "node:assert/strict";
import { canBatchAtomically, promptsFor } from "../lib/batchPlan.ts";

// the steps each flow sends (lib/client/uniPairBuy.ts, lib/client/arcVenueBuy.ts, lib/client/arcRoutes.ts)
const PAIR_SELL_FIRST = [3]; // approve token -> venue, token -> stock, stock instant sell (hub.redeem): one batch
const PAIR_SELL = [2]; // already approved
const PAIR_BUY_FIRST = [1, 2]; // the instant stock buy (native USDC, no approval) | approve stock + buy (after delivery)
const PAIR_BUY = [1, 1];
const SWAP_FIRST = [2]; // approve + swap
const SWAP = [1];

test("a batching wallet signs each step once: pair sell 1, pair buy 2, swap 1", () => {
  for (const s of ["supported", "ready"]) {
    assert.equal(promptsFor(PAIR_SELL_FIRST, s), 1);
    assert.equal(promptsFor(PAIR_SELL, s), 1);
    assert.equal(promptsFor(PAIR_BUY_FIRST, s), 2);
    assert.equal(promptsFor(PAIR_BUY, s), 2);
    assert.equal(promptsFor(SWAP_FIRST, s), 1);
    assert.equal(promptsFor(SWAP, s), 1);
  }
});

test("any other wallet signs the same calls one by one (the approval only the first time)", () => {
  for (const s of ["unsupported", undefined]) {
    assert.equal(canBatchAtomically(s), false);
    assert.equal(promptsFor(PAIR_SELL_FIRST, s), 3);
    assert.equal(promptsFor(PAIR_SELL, s), 2);
    assert.equal(promptsFor(PAIR_BUY_FIRST, s), 3);
    assert.equal(promptsFor(PAIR_BUY, s), 2);
    assert.equal(promptsFor(SWAP_FIRST, s), 2);
    assert.equal(promptsFor(SWAP, s), 1);
  }
});

test("empty steps cost nothing", () => {
  assert.equal(promptsFor([0, 1], "supported"), 1);
  assert.equal(promptsFor([], "unsupported"), 0);
});
