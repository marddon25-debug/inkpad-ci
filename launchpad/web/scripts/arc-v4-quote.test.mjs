// lib/arcV4Quote.ts: the local v4 single-range quote. Self-consistency against the position maths
// (lib/arcV4Math.ts) and the v4 SwapMath shape: fees, direction, range edge, monotonic, sub-millisecond.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { quoteArcV4 } = await import("../lib/arcV4Quote.ts");
const { arcV4PositionAmounts, arcV4Price } = await import("../lib/arcV4Math.ts");
const { arcCandidateSqrtPriceAtTick } = await import("../lib/arcCandidatePreparation.ts");

// A launcher-like pool: token is currency1 (USDC is 0x36.. < most tokens), seeded range [-887220, upper], opening at
// upper (~1e18 raw token per raw USDC ≈ $1e-6 a token); buys move the price DOWN from there.
const lower = -887220, upper = 414_000;
const sqrt = arcCandidateSqrtPriceAtTick(400_020);
const pool = { sqrtPriceX96: sqrt, liquidity: 10n ** 24n, lower, upper, tokenIsCurrency0: false, lpFeePips: 0 };

test("a small buy fills at the spot price (no fees), and fees come off as stated", () => {
  const usdc = 1_000_000n; // $1
  const q = quoteArcV4(pool, "buy", usdc);
  const spot = arcV4Price(sqrt, false); // USDC per whole token
  const tokens = Number(q.out) / 1e18;
  assert.ok(Math.abs(tokens * spot - 1) < 0.01, `$1 buys ~$1 of tokens at spot (${tokens * spot})`);
  const lp = quoteArcV4({ ...pool, lpFeePips: 10_000 }, "buy", usdc); // 1% LP fee
  assert.ok(Math.abs(Number(lp.out) / Number(q.out) - 0.99) < 0.001);
  const hook = quoteArcV4(pool, "buy", usdc, 100, 100); // 1% in + 1% out
  assert.ok(Math.abs(Number(hook.out) / Number(q.out) - 0.99 * 0.99) < 0.001);
});

test("buy then sell the same tokens returns the input (no fees), within rounding", () => {
  const usdc = 50_000_000n;
  const b = quoteArcV4(pool, "buy", usdc);
  const s = quoteArcV4({ ...pool, sqrtPriceX96: b.sqrtAfter }, "sell", b.out);
  assert.ok(usdc - s.out >= 0n && usdc - s.out <= 2n, `round trip lost ${usdc - s.out} raw`);
});

test("a sell past the opening price is capped at the USDC the range holds, and reports a partial fill", () => {
  // Buys never empty this range (token-is-currency1 seeded down to the min tick: the last tokens cost without bound);
  // the real edge is a sell that pushes the price back up to the opening price, where the range holds no USDC.
  const held = arcV4PositionAmounts(pool.liquidity, sqrt, lower, upper, false).quote;
  const q = quoteArcV4(pool, "sell", 10n ** 40n);
  assert.ok(q.out <= held && held - q.out <= held / 1_000_000n + 1n, "out = all the USDC the range holds");
  assert.ok(q.filled < 10n ** 40n, "partial fill");
  assert.equal(q.sqrtAfter, arcCandidateSqrtPriceAtTick(upper));
});

test("quotes rise with size, impact grows, and 10k quotes take well under 100 ms", () => {
  let prev = 0n, prevImpact = -1;
  for (const usd of [1n, 10n, 100n, 1_000n, 10_000n]) {
    const q = quoteArcV4(pool, "buy", usd * 1_000_000n);
    assert.ok(q.out > prev);
    assert.ok(q.priceImpactBps >= prevImpact);
    prev = q.out; prevImpact = q.priceImpactBps;
  }
  const t0 = performance.now();
  for (let i = 0; i < 10_000; i++) quoteArcV4(pool, i % 2 ? "buy" : "sell", BigInt(1_000_000 + i) * 1_000n);
  const per = (performance.now() - t0) / 10_000;
  assert.ok(per < 0.05, `${(per * 1000).toFixed(1)} µs per quote`);
});
