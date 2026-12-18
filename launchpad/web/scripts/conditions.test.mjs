// The server-watched conditional-order core (lib/live/conditionTypes.ts): the per-kind validation
// and the trigger evaluation the watcher runs. Ported from the terminal's demo engine so the
// launchpad fires stop / TP-SL / trailing / DCA on exactly the same rules. Pure logic.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { validateCondition, newCondition, evaluateCondition } = await import("../lib/live/conditionTypes.ts");

const MAKER = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const base = { maker: MAKER, chain: "arc-mainnet", token: TOKEN, symbol: "FOO", amount: "100", slippageBps: 300 };

test("validateCondition enforces each kind's rules", () => {
  assert.equal(validateCondition({ ...base, side: "sell", kind: "stop", limitPrice: 1 }), null);
  assert.ok(validateCondition({ ...base, side: "sell", kind: "stop", limitPrice: 0 })); // no trigger price
  // bracket: sell only, tp > sl
  assert.equal(validateCondition({ ...base, side: "sell", kind: "bracket", tpPrice: 5, slPrice: 1 }), null);
  assert.ok(validateCondition({ ...base, side: "buy", kind: "bracket", tpPrice: 5, slPrice: 1 })); // must be sell
  assert.ok(validateCondition({ ...base, side: "sell", kind: "bracket", tpPrice: 1, slPrice: 5 })); // tp <= sl
  // trailing: sell only, 0.5–50%
  assert.equal(validateCondition({ ...base, side: "sell", kind: "trailing", trail: 10 }), null);
  assert.ok(validateCondition({ ...base, side: "sell", kind: "trailing", trail: 0.1 }));
  assert.ok(validateCondition({ ...base, side: "sell", kind: "trailing", trail: 60 }));
  // dca: interval + rounds
  assert.equal(validateCondition({ ...base, side: "buy", kind: "dca", dca: { everyMs: 86400000, rounds: 5 } }), null);
  assert.ok(validateCondition({ ...base, side: "buy", kind: "dca", dca: { everyMs: 123, rounds: 5 } })); // bad interval
  assert.ok(validateCondition({ ...base, side: "buy", kind: "dca", dca: { everyMs: 86400000, rounds: 1 } })); // < 2 rounds
  // amount must be positive
  assert.ok(validateCondition({ ...base, amount: "0", side: "sell", kind: "stop", limitPrice: 1 }));
});

test("newCondition seeds trailing peak and dca schedule", () => {
  const now = 1_000_000;
  const trail = newCondition({ ...base, side: "sell", kind: "trailing", trail: 10 }, now, 7.5);
  assert.equal(trail.peak, 7.5);
  assert.equal(trail.status, "armed");
  const dca = newCondition({ ...base, side: "buy", kind: "dca", dca: { everyMs: 3600000, rounds: 4 } }, now);
  assert.equal(dca.dca.nextAt, now);
  assert.equal(dca.dca.rounds, 4);
  assert.equal(dca.dca.done, 0);
});

test("evaluateCondition: stop fires on the observed price touching the trigger", () => {
  const sell = newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 2 }, 0);
  assert.equal(evaluateCondition(sell, 2.5, 1).fire, false); // above the stop → not yet
  assert.equal(evaluateCondition(sell, 2, 1).fire, true); // touched → fire
  assert.equal(evaluateCondition(sell, 1.5, 1).fire, true);
  const buy = newCondition({ ...base, side: "buy", kind: "stop", limitPrice: 3 }, 0);
  assert.equal(evaluateCondition(buy, 2.5, 1).fire, false); // below breakout
  assert.equal(evaluateCondition(buy, 3.1, 1).fire, true); // broke out
});

test("evaluateCondition: bracket fires on whichever of TP / SL is reached", () => {
  const o = newCondition({ ...base, side: "sell", kind: "bracket", tpPrice: 5, slPrice: 1 }, 0);
  assert.equal(evaluateCondition(o, 3, 1).fire, false);
  assert.equal(evaluateCondition(o, 5, 1).reason, "Take-profit hit.");
  assert.equal(evaluateCondition(o, 1, 1).reason, "Stop-loss hit.");
});

test("evaluateCondition: trailing ratchets the peak up and fires on the pullback", () => {
  const o = newCondition({ ...base, side: "sell", kind: "trailing", trail: 20 }, 0, 10);
  // Peak rises with price (persisted via the returned peak).
  const up = evaluateCondition(o, 12, 1);
  assert.equal(up.fire, false);
  assert.equal(up.peak, 12);
  o.peak = up.peak; // the watcher persists it
  // 20% below the 12 peak = 9.6 → a drop to 9.5 fires.
  assert.equal(evaluateCondition(o, 9.6, 1).fire, true);
  assert.equal(evaluateCondition(o, 9.5, 1).fire, true);
  assert.equal(evaluateCondition(o, 11, 1).fire, false); // small pullback, not enough
});

test("evaluateCondition: dca is due on schedule, and expiry closes a price order", () => {
  const d = newCondition({ ...base, side: "buy", kind: "dca", dca: { everyMs: 3600000, rounds: 3 } }, 0);
  assert.equal(evaluateCondition(d, 0, 0).dueRound, true); // nextAt = now
  d.dca.nextAt = 10_000;
  assert.equal(evaluateCondition(d, 0, 5_000).dueRound, false);
  assert.equal(evaluateCondition(d, 0, 10_000).dueRound, true);
  const stop = newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 2, durationMs: 3600000 }, 0);
  assert.equal(evaluateCondition(stop, 2.5, 3600001).reason, "expired");
});

test("limit: buy fills at/below, sell at/above (watched, then a signed market trade)", () => {
  const buy = newCondition({ ...base, side: "buy", kind: "limit", limitPrice: 2 }, 0);
  assert.equal(buy.trigger, "below");
  assert.equal(evaluateCondition(buy, 2.1, 1).fire, false);
  assert.equal(evaluateCondition(buy, 2, 1).fire, true);
  const sell = newCondition({ ...base, side: "sell", kind: "limit", limitPrice: 5 }, 0);
  assert.equal(evaluateCondition(sell, 4.9, 1).fire, false);
  assert.equal(evaluateCondition(sell, 5.2, 1).fire, true);
  assert.ok(validateCondition({ ...base, side: "buy", kind: "limit", limitPrice: 0 }));
});

test("market-cap basis compares the market cap (fixed 1B supply), not the price", () => {
  const o = newCondition({ ...base, side: "sell", kind: "stop", basis: "mcap", limitPrice: 500_000 }, 0);
  assert.equal(o.basis, "mcap");
  assert.equal(evaluateCondition(o, 0.0006, 1).fire, false); // 600k mcap
  assert.equal(evaluateCondition(o, 0.0005, 1).fire, true); // 500k mcap via price × 1B
  assert.equal(evaluateCondition(o, 1, 1, 400_000).fire, true); // an explicit mcap read wins
  const br = newCondition({ ...base, side: "sell", kind: "bracket", basis: "mcap", tpPrice: 2e6, slPrice: 1e5 }, 0);
  assert.equal(evaluateCondition(br, 0.0025, 1).reason, "Take-profit hit.");
  // trailing ignores the basis (a ratio of the price)
  assert.equal(newCondition({ ...base, side: "sell", kind: "trailing", trail: 10, basis: "mcap" }, 0, 1).basis, undefined);
  assert.ok(validateCondition({ ...base, side: "sell", kind: "stop", basis: "volume", limitPrice: 1 }));
});

test("move: fires on a % move from the value seen when armed, up or down", () => {
  const up = newCondition({ ...base, side: "sell", kind: "move", movePct: 50 }, 0, 2);
  assert.equal(up.refValue, 2);
  assert.equal(evaluateCondition(up, 2.9, 1).fire, false);
  assert.equal(evaluateCondition(up, 3, 1).fire, true);
  const down = newCondition({ ...base, side: "buy", kind: "move", movePct: -20, basis: "mcap" }, 0, 0, 1_000_000);
  assert.equal(down.refValue, 1_000_000);
  assert.equal(evaluateCondition(down, 0.00085, 1).fire, false); // 850k
  assert.equal(evaluateCondition(down, 0.0008, 1).fire, true); // 800k = -20%
  const noRef = newCondition({ ...base, side: "sell", kind: "move", movePct: 10 }, 0, 0);
  assert.equal(evaluateCondition(noRef, 5, 1).fire, false); // never fires without a reference
  assert.ok(validateCondition({ ...base, side: "sell", kind: "move", movePct: 0.5 }));
  assert.ok(validateCondition({ ...base, side: "sell", kind: "move", movePct: -99 }));
  assert.equal(validateCondition({ ...base, side: "buy", kind: "move", movePct: -50 }), null);
});
