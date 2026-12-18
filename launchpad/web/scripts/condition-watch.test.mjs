// The conditional-order watcher's pure pass (lib/live/conditionWatch.ts): cadence, the per-wallet
// evaluation the 1.5 s tick runs, the "fires right away" ticket warning, the default trigger seed,
// and the KyberSwap route price used for Arc tokens from other launchpads.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { tickWallet, triggersNow, defaultTrigger, kyberRoutePrice, nextTickDelay, TICK_ARMED_MS, DISPLAY_WRITE_MS } = await import("../lib/live/conditionWatch.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");

const MAKER = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const base = { maker: MAKER, chain: "arc-mainnet", token: TOKEN, symbol: "FOO", amount: "100", slippageBps: 300 };
const P = (price, mcap = price * 1e9) => () => ({ price, mcap });

test("watcher ticks every 1.5 s while armed, 5 s idle", () => {
  assert.equal(nextTickDelay(1), TICK_ARMED_MS);
  assert.ok(TICK_ARMED_MS <= 2000);
  assert.equal(nextTickDelay(0), 1000);
  assert.ok(TICK_ARMED_MS <= 300, "armed orders are checked several times a second");
});

test("stop-loss fires once the price touches the trigger, and only then", () => {
  const now = 1_000_000;
  const o = newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 0.9 }, now);
  let r = tickWallet([o], P(1), now + 1000);
  assert.equal(r.fired.length, 0);
  assert.equal(o.status, "armed");
  r = tickWallet([o], P(0.9), now + 2000);
  assert.equal(r.fired.length, 1);
  assert.equal(o.status, "triggered");
  assert.ok(r.changed);
  // already triggered: a second pass never re-fires (no duplicate push)
  r = tickWallet([o], P(0.5), now + 3000);
  assert.equal(r.fired.length, 0);
});

test("TP/SL bracket fires on either side; limit buy fires at/below", () => {
  const now = 5_000;
  const b = newCondition({ ...base, side: "sell", kind: "bracket", tpPrice: 2, slPrice: 0.8 }, now);
  assert.equal(tickWallet([b], P(1), now).fired.length, 0);
  assert.equal(tickWallet([b], P(0.79), now).fired[0].reason, "Stop-loss hit.");
  const b2 = newCondition({ ...base, side: "sell", kind: "bracket", tpPrice: 2, slPrice: 0.8 }, now);
  assert.equal(tickWallet([b2], P(2.1), now).fired[0].reason, "Take-profit hit.");
  const l = newCondition({ ...base, side: "buy", kind: "limit", limitPrice: 0.5 }, now);
  assert.equal(tickWallet([l], P(0.6), now).fired.length, 0);
  assert.equal(tickWallet([l], P(0.5), now).fired.length, 1);
});

test("market-cap trigger uses the observed mcap (not price x 1B) for other launchpads' tokens", () => {
  const now = 9_000;
  // A token with 10M supply: price 1 → mcap 10M. A 1B-supply assumption would read 1B and miss the SL.
  const o = newCondition({ ...base, side: "sell", kind: "stop", basis: "mcap", limitPrice: 9_000_000 }, now);
  assert.equal(tickWallet([o], P(1, 10_000_000), now).fired.length, 0);
  assert.equal(tickWallet([o], P(0.85, 8_500_000), now).fired.length, 1);
});

test("a price of 0 (unread) never fires and never writes", () => {
  const now = 10_000;
  const o = newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 0.9 }, now);
  const r = tickWallet([o], () => undefined, now + 1000);
  assert.equal(r.fired.length, 0);
  assert.equal(r.changed, false);
  assert.equal(r.armed, 1);
});

test("display price is written at most every 15 s (no KV write every 1.5 s tick)", () => {
  const now = 100_000;
  const o = newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 0.5 }, now);
  assert.ok(tickWallet([o], P(1), now + 1).changed); // first observed price
  assert.equal(tickWallet([o], P(1.01), now + 1500).changed, false);
  assert.ok(tickWallet([o], P(1.02), now + 1 + DISPLAY_WRITE_MS).changed);
});

test("trailing stop ratchets its peak and fires on the pullback; expiry expires", () => {
  const now = 50_000;
  const t = newCondition({ ...base, side: "sell", kind: "trailing", trail: 10 }, now, 1);
  assert.equal(tickWallet([t], P(2), now + 1).fired.length, 0);
  assert.equal(t.peak, 2);
  assert.equal(tickWallet([t], P(1.85), now + 2).fired.length, 0);
  assert.equal(tickWallet([t], P(1.79), now + 3).fired.length, 1);
  const e = newCondition({ ...base, side: "sell", kind: "stop", limitPrice: 0.9, durationMs: 3600000 }, now);
  const r = tickWallet([e], P(1), now + 3600000);
  assert.equal(e.status, "expired");
  assert.equal(r.expired, 1);
  assert.equal(r.active, 0);
});

test("the ticket's default trigger no longer fires on the first tick", () => {
  const price = 0.0062;
  for (const [kind, side] of [["stop", "sell"], ["stop", "buy"], ["limit", "buy"], ["limit", "sell"]]) {
    // The old default (trigger = the market) fired at once.
    assert.equal(triggersNow({ ...base, kind, side, limitPrice: price }, price, price * 1e9), true, `${kind} ${side} at market`);
    const d = defaultTrigger(kind, side, price);
    assert.equal(triggersNow({ ...base, kind, side, limitPrice: d }, price, price * 1e9), false, `${kind} ${side} default`);
  }
  // SL above the market (or TP below) is flagged
  assert.equal(triggersNow({ ...base, kind: "bracket", side: "sell", tpPrice: 2, slPrice: 1.1 }, 1, 1e9), true);
  assert.equal(triggersNow({ ...base, kind: "bracket", side: "sell", tpPrice: 2, slPrice: 0.8 }, 1, 1e9), false);
});

test("KyberSwap route price: Kyber's mid when known, else the USDC out", () => {
  // ARGUS, measured 2026-10-26: 1000 tokens → amountInUsd 6.2144…
  assert.ok(Math.abs(kyberRoutePrice({ amountInUsd: "6.214459168402521", amountOut: "6215712" }, 1000) - 0.0062144) < 1e-6);
  // A UniPad v4 token Kyber has no mid for: amountInUsd "0" → out amount (1M tokens → 2.876085 USDC)
  assert.ok(Math.abs(kyberRoutePrice({ amountInUsd: "0", amountOut: "2876085" }, 1_000_000) - 2.876085e-6) < 1e-12);
  assert.equal(kyberRoutePrice({ amountInUsd: "0", amountOut: "0" }, 1), 0);
  // dust out (1 token of a $3e-6 token → "3") is refused, so the caller retries with 1M tokens
  assert.equal(kyberRoutePrice({ amountInUsd: "0", amountOut: "3" }, 1), 0);
  assert.equal(kyberRoutePrice(null, 1), 0);
});
