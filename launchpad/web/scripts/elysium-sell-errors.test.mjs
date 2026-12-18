import assert from "node:assert/strict";
import { test } from "node:test";
import { explainTradeError, unreadable } from "../lib/client/tradeErrors.ts";

// fork 2026-11-05: a sell past a wallet's balance reverted inside the router with a custom error that viem decoded as text
test("a binary revert reason is replaced by plain words", () => {
  const e = Object.assign(new Error("x"), { shortMessage: "Execution reverted with reason: \u0004\\K\u0002." });
  assert.match(explainTradeError(e), /refused this trade without a readable reason/);
  assert.doesNotMatch(explainTradeError(e), /\u0004/);
});

test("a readable revert reason is kept as it is", () => {
  const e = Object.assign(new Error("x"), { shortMessage: "Execution reverted with reason: TRANSFER_FROM_FAILED." });
  assert.equal(explainTradeError(e), "Execution reverted with reason: TRANSFER_FROM_FAILED.");
});

test("unreadable: control characters or mostly non-letters", () => {
  assert.equal(unreadable("\u0004\\K\u0002."), true);
  assert.equal(unreadable("%$#@!*&^"), true);
  assert.equal(unreadable(""), true);
  assert.equal(unreadable("Pool is locked"), false);
  assert.equal(unreadable("InsufficientOutput(12, 34)"), false);
});
