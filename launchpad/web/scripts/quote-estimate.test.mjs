// Instant "You get": estimate vs exact, and stale-quote cancellation (lib/quoteEstimate.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { linearOut, scaleBy, pickShown, LatestOnly } from "../lib/quoteEstimate.ts";

test("linear: 5 USDC at $0.000005 per token buys 1,000,000 tokens (18 dp)", () => {
  const out = linearOut({ side: "buy", amountIn: 5_000_000n, decIn: 6, decOut: 18, priceUsd: 0.000005 });
  assert.ok(out !== null);
  const whole = Number(out / 10n ** 12n) / 1e6;
  assert.ok(Math.abs(whole - 1_000_000) / 1_000_000 < 1e-9, String(whole));
});

test("linear: selling 2,000,000 tokens at $0.000005 gives 10 USDC (6 dp)", () => {
  const out = linearOut({ side: "sell", amountIn: 2_000_000n * 10n ** 18n, decIn: 18, decOut: 6, priceUsd: 0.000005 });
  assert.ok(out !== null && Math.abs(Number(out) - 10_000_000) <= 1, String(out));
});

test("no price, no amount: no estimate (never a made-up number)", () => {
  assert.equal(linearOut({ side: "buy", amountIn: 1n, decIn: 6, decOut: 18, priceUsd: 0 }), null);
  assert.equal(linearOut({ side: "buy", amountIn: 0n, decIn: 6, decOut: 18, priceUsd: 1 }), null);
});

test("scaling by the last exact/linear ratio", () => {
  assert.equal(scaleBy(1_000_000n, 0.97), 970_000n);
  assert.equal(scaleBy(1_000_000n, NaN), 1_000_000n);
});

test("only the exact quote for THIS input is exact; otherwise local, then estimate", () => {
  assert.deepEqual(pickShown({ exact: 10n, exactKey: "a", key: "a", local: 9n, estimate: 8n }), { value: 10n, kind: "exact" });
  // an exact quote for a previous keystroke never shows as exact for the new one
  assert.deepEqual(pickShown({ exact: 10n, exactKey: "a", key: "b", local: 9n, estimate: 8n }), { value: 9n, kind: "local" });
  assert.deepEqual(pickShown({ exact: 10n, exactKey: "a", key: "b", local: null, estimate: 8n }), { value: 8n, kind: "estimate" });
  assert.deepEqual(pickShown({ exact: null, exactKey: null, key: "b", local: null, estimate: null }), { value: null, kind: null });
});

test("latest wins: a slow answer for an older keystroke is dropped", async () => {
  const l = new LatestOnly();
  const applied = [];
  const ask = (amount, ms) => { const n = l.next(); return new Promise((r) => setTimeout(r, ms)).then(() => { if (l.isLatest(n)) applied.push(amount); }); };
  await Promise.all([ask("5", 40), ask("50", 5)]); // "5" answers last but was superseded by "50"
  assert.deepEqual(applied, ["50"]);
});
