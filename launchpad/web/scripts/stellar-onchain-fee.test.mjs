// The Stellar on-chain platform fee in the web helpers (lib/stellar/curve.ts, codec.ts, errors.ts)
// against the contracts (contracts/stellar/pad_launch, token levy + pad sell_pool) and the
// testnet proof e2e-results/testnet-2026-10-16-CAGRMWK2.json (pad CCGLOE4R…MTM, 1% platform fee).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/stellar/curve.ts");
const codec = await import("../lib/stellar/codec.ts");
const errors = await import("../lib/stellar/errors.ts");

test("pool levy reproduces what the testnet platform receiver got on every route", () => {
  // [route, token leg, bps, receiver delta] from the testnet e2e
  const rows = [
    ["router buy", 661560628773n, 100, 6615606288n],
    ["router sell", 654945022485n, 100, 6549450225n],
    ["aggregator buy", 661555134062n, 100, 6615551341n],
    ["aggregator sell", 654939582721n, 100, 6549395828n],
    ["pair buy", 661549639425n, 100, 6615496395n],
    ["pair sell", 654934143030n, 100, 6549341431n],
    ["router buy after lowering to 0.5%", 661534510275n, 50, 3307672552n],
  ];
  for (const [label, leg, bps, got] of rows) assert.equal(c.poolLevy(leg, bps), got, label);
  assert.equal(c.poolBuyReceived(661560628773n, 100), 661560628773n - 6615606288n);
});

test("sell_pool split matches the chain: 100% of the balance, levy out of the amount", () => {
  const q = c.poolSellable(654928703413n, 100);
  assert.equal(q, 648444260804n); // `sold` of the testnet sell_pool
  assert.equal(654928703413n - q, 6484442609n); // its levy
  const p = c.quotePoolSell(654928703413n, 100, 10n ** 11n, 10n ** 15n);
  assert.equal(p.sold + p.levy, 654928703413n);
});

test("poolSellable is the exact max x with x + ceil(x*bps) <= balance, at 0%, 1% and 6%", () => {
  for (const bps of [0, 1, 100, 333, 600]) {
    for (const bal of [0n, 1n, 2n, 99n, 101n, 10_000n, 10_001n, 123_456_789n, 10n ** 16n]) {
      const x = c.poolSellable(bal, bps);
      assert.ok(x + c.poolLevy(x, bps) <= bal, `${bal} ${bps}`);
      if (bal > 0n) assert.ok(x + 1n + c.poolLevy(x + 1n, bps) > bal, `not max ${bal} ${bps}`);
    }
  }
  assert.equal(c.poolSellable(12345n, 0), 12345n);
});

test("Soroswap get_amount_out rounds the 0.3% fee up (library quotes.rs)", () => {
  // 1000 in: fee ceil(3) = 3 -> 997 in; the 997/1000 float formula agrees here
  assert.equal(c.soroswapAmountOut(1000n, 10n ** 9n, 10n ** 9n), (997n * 10n ** 9n) / (10n ** 9n + 997n));
  // 1001 in: fee ceil(3.003) = 4 -> 997 in, where 997/1000 would credit 997.997
  assert.equal(c.soroswapAmountOut(1001n, 10n ** 9n, 10n ** 9n), (997n * 10n ** 9n) / (10n ** 9n + 997n));
});

test("fee terms decode from both pad generations", () => {
  const nu = codec.decodeFeeTerms({ fee_bps: 150, platform_fee_bps: 100, creator_fee_bps: 50 });
  assert.deepEqual(nu, { feeBps: 150n, creatorShareBps: 3333n, platformFeeBps: 100n, creatorFeeBps: 50n, poolLevyBps: 100n, onchainFee: true });
  // config has no fee_bps on new pads: the total is derived
  assert.equal(codec.decodeFeeTerms({ platform_fee_bps: 600, creator_fee_bps: 100 }).feeBps, 700n);
  const old = codec.decodeFeeTerms({ fee_bps: 100, creator_share_bps: 5000 });
  assert.deepEqual(old, { feeBps: 100n, creatorShareBps: 5000n, platformFeeBps: 50n, creatorFeeBps: 50n, poolLevyBps: 0n, onchainFee: false });
});

test("pool_sold events decode", () => {
  const e = codec.decodePadEvent(["pool_sold", "CTOKEN", "GSELLER"], { tokens: 10n, sold: 9n, levy: 1n, xlm_out: 5n });
  assert.deepEqual(e, { kind: "pool_sold", token: "CTOKEN", seller: "GSELLER", tokens: 10n, sold: 9n, levy: 1n, xlmOut: 5n });
});

test("a whole-balance router sell explains the levy (token error 10), not a bare refusal", () => {
  const tok = "C" + "B".repeat(55);
  const raw = `HostError: Error(Contract, #10)\n0: [Diagnostic Event] contract:${tok}, topics:[error, Error(Contract, #10)], data:"x"`;
  const msg = errors.explainStellarError(raw, { padId: "C" + "A".repeat(55), xlmSac: "C" + "X".repeat(55), router: "C" + "R".repeat(55), action: "swap" });
  assert.match(msg, /on top of every sell/);
  assert.equal(errors.PAD_ERRORS[30], "A market's platform fee can only be lowered, never raised.");
});
