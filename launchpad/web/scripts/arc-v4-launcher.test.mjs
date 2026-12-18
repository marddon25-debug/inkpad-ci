// ArcV4Launcher web maths and form rules (lib/arcV4Math.ts, lib/client/arcV4Launch.ts arcV4Params).
// Offline. The numbers are the ones contracts/test/ArcV4Launcher*.t.sol and the eth_simulateV1 run
// (contracts/ops/arc-alloc-2026-10-16/sim-arc-v4.mjs) produce on chain.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const M = await import("../lib/arcV4Math.ts");
const { arcV3EncodeSqrtPrice } = await import("../lib/arcV3Preparation.ts");
const { arcCandidateSqrtPriceAtTick } = await import("../lib/arcCandidatePreparation.ts");

const SUPPLY = 10n ** 27n;
const Q96 = 1n << 96n;

test("price from sqrtPriceX96 is USDC per whole token, both currency orders", () => {
  const cap = 5_000_000_000n; // 5,000 USDC fully diluted
  const t0 = M.arcV4Price(arcV3EncodeSqrtPrice(cap, SUPPLY), true);
  const t1 = M.arcV4Price(arcV3EncodeSqrtPrice(SUPPLY, cap), false);
  assert.ok(Math.abs(t0 - 5e-6) / 5e-6 < 1e-9, `token0 ${t0}`);
  assert.ok(Math.abs(t1 - 5e-6) / 5e-6 < 1e-9, `token1 ${t1}`);
  assert.equal(M.arcV4Price(0n, true), 0);
});

test("the venue's seed range starts at the opening price and runs to the end of the curve", () => {
  const cap = 5_000_000_000n;
  const a = M.arcV4SeedRange(cap, true);
  assert.equal(a.upper, 887220);
  assert.ok(a.lower % 60 === 0);
  assert.ok(arcCandidateSqrtPriceAtTick(a.lower) <= arcV3EncodeSqrtPrice(cap, SUPPLY));
  const b = M.arcV4SeedRange(cap, false);
  assert.equal(b.lower, -887220);
  assert.ok(b.upper % 60 === 0);
  assert.ok(arcCandidateSqrtPriceAtTick(b.upper) >= arcV3EncodeSqrtPrice(SUPPLY, cap));
});

test("audit B-3: token-is-currency1 seed range never opens above the requested cap (mirrors ArcV4Launcher)", () => {
  // The cap the forge regression uses (test/arc-audit/ArcAuditV4Integration.t.sol): floor tick on the
  // 60-grid, target between ticks. Before the fix the venue opened at 5,025,491,404 > 5,024,992,364.
  const m = 5_024_992_364n;
  const target = arcV3EncodeSqrtPrice(SUPPLY, m);
  const { upper } = M.arcV4SeedRange(m, false);
  assert.ok(arcCandidateSqrtPriceAtTick(upper) >= target, "opening price at or below the cap");
  const fdv = M.arcV4Price(arcCandidateSqrtPriceAtTick(upper), false) * 1e9; // USDC for 1B tokens
  assert.ok(fdv <= Number(m) / 1e6 && fdv >= (Number(m) / 1e6) * 0.9939, `fdv ${fdv}`);
  // every cap in the launcher's range, both orders: never above, within one 60-tick step below
  for (const cap of [1_000_000_000n, 5_000_000_000n, 1_234_567_891n, 7_777_777_777n, 999_999_999_999n, 10_000_000_000_000n]) {
    const t1 = M.arcV4Price(arcCandidateSqrtPriceAtTick(M.arcV4SeedRange(cap, false).upper), false) * 1e9;
    const t0 = M.arcV4Price(arcCandidateSqrtPriceAtTick(M.arcV4SeedRange(cap, true).lower), true) * 1e9;
    for (const v of [t0, t1]) assert.ok(v <= (Number(cap) / 1e6) * (1 + 1e-12) && v >= (Number(cap) / 1e6) * 0.9939, `${cap}: ${v}`);
  }
});

test("audit B-2: a slot0 parked at the price limit reads as the seeded edge, not 0 or infinity", () => {
  const MIN = 4295128740n, MAX = 1461446703485210103287273052203988822378723970341n;
  for (const t0 of [true, false]) {
    const { lower, upper } = M.arcV4SeedRange(5_000_000_000n, t0);
    const edge = arcCandidateSqrtPriceAtTick(t0 ? lower : upper);
    const pushed = t0 ? MIN : MAX; // a free 1-wei sell into zero liquidity parks slot0 here
    assert.equal(M.arcV4ClampSqrt(pushed, lower, upper), edge);
    const p = M.arcV4Price(M.arcV4ClampSqrt(pushed, lower, upper), t0);
    assert.ok(Math.abs(p * 1e9 - 5000) / 5000 < 0.007, `seeded price kept: ${p}`);
    const inside = t0 ? edge + 1n : edge - 1n;
    assert.equal(M.arcV4ClampSqrt(inside, lower, upper), inside, "inside the range: untouched");
  }
});

test("position amounts round-trip the seeded token side at the opening price", () => {
  const pooled = 800_000_000n * 10n ** 18n;
  const { lower, upper } = M.arcV4SeedRange(5_000_000_000n, true);
  const sa = arcCandidateSqrtPriceAtTick(lower);
  const sb = arcCandidateSqrtPriceAtTick(upper);
  const L = (pooled * ((sa * sb) / Q96)) / (sb - sa);
  const at = M.arcV4PositionAmounts(L, sa, lower, upper, true);
  assert.equal(at.quote, 0n, "single-sided: no USDC at the open");
  assert.ok(Number(pooled - at.token) / Number(pooled) < 1e-9, "token side recovered");
  // above the open, part of the supply has become USDC
  const later = M.arcV4PositionAmounts(L, arcCandidateSqrtPriceAtTick(lower + 6000), lower, upper, true);
  assert.ok(later.quote > 0n && later.token < at.token);
});

test("a v4 Swap event decodes to the swapper's side and gross amounts", () => {
  assert.deepEqual(M.arcV4DecodeSwap(-200_000_000n, 9n * 10n ** 24n, false), { side: "buy", tokenRaw: 9n * 10n ** 24n, quoteRaw: 200_000_000n });
  assert.deepEqual(M.arcV4DecodeSwap(-(10n ** 24n), 5_600_000n, true), { side: "sell", tokenRaw: 10n ** 24n, quoteRaw: 5_600_000n });
});

test("Transfer logs fold into balances (mint from zero is not a debit)", () => {
  const Z = "0x0000000000000000000000000000000000000000";
  const b = M.arcFoldTransfers(new Map(), [
    { from: Z, to: "0xAAaa000000000000000000000000000000000001", value: 100n },
    { from: "0xaaaa000000000000000000000000000000000001", to: "0xbbbb000000000000000000000000000000000002", value: 40n },
  ]);
  assert.equal(b.get("0xaaaa000000000000000000000000000000000001"), 60n);
  assert.equal(b.get("0xbbbb000000000000000000000000000000000002"), 40n);
  assert.equal(b.has(Z), false);
});

test("create-form rules match the launcher (1,000..10M USDC cap, creator tax <= 2%)", async () => {
  const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("../lib/client/arcV4Launch.ts", import.meta.url), "utf8"));
  assert.match(src, /ARC_V4_MIN_OPEN_MCAP_USDC = 1_000/);
  assert.match(src, /ARC_V4_MAX_OPEN_MCAP_USDC = 10_000_000/);
  assert.match(src, /p\.taxBps > 200/);
  assert.match(src, /fetchAllocationPermit/);
});
