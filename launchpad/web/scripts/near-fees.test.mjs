#!/usr/bin/env node
// lib/near/padNear.ts: the on-chain platform fee (2026-10-16). Per-launch platform + creator
// fees read from either layout, the token levy (= the contract's fee_on, rounded up), levy-aware
// Ref minimums at 0%, 1.5% and 7% (6% platform + 1% creator), the disclosure, and the Ref tx shapes.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const n = await import("../lib/near/padNear.ts");

test("fees from the new layout and from markets before 2026-10-16", () => {
  assert.deepEqual(n.nearFees({ fee_bps: 150, creator_share_bps: 3333, platform_fee_bps: 100, creator_fee_bps: 50, levy_on_venues: true }),
    { platformBps: 100, creatorBps: 50, totalBps: 150, onAnyApp: true });
  assert.deepEqual(n.nearFees({ fee_bps: 700, platform_fee_bps: 600, creator_fee_bps: 100 }), { platformBps: 600, creatorBps: 100, totalBps: 700, onAnyApp: true });
  // Old markets: 1% split 50/50, curve only.
  assert.deepEqual(n.nearFees({ fee_bps: 100, creator_share_bps: 5000 }), { platformBps: 50, creatorBps: 50, totalBps: 100, onAnyApp: false });
  assert.equal(n.MAX_PLATFORM_FEE_BPS, 600);
});

test("levy = fee_on (rounded up), exact at 0%, 1.5%, 7%", () => {
  assert.equal(n.levyOn(264_366_666_666_666n, 150), 3_965_500_000_000n); // testnet proof, Ref sell
  assert.equal(n.levyOn(10_000_000n, 700), 700_000n);
  assert.equal(n.levyOn(1n, 150), 1n);
  assert.equal(n.levyOn(123_456n, 0), 0n);
});

test("Ref minimums cover the levy (sell: net amount; buy: Ref checks before the levy)", () => {
  for (const bps of [0, 150, 700]) {
    const s = n.refSellMin(1_000_000_000n, bps, 5_000_000n, 100);
    assert.equal(s.levy + s.net, 1_000_000_000n);
    assert.equal(s.minOut, 4_950_000n);
    const b = n.refBuyMin(1_000_000_000n, bps, 100);
    assert.equal(b.minOut, 990_000_000n);
    assert.equal(b.received, 1_000_000_000n - n.levyOn(1_000_000_000n, bps));
    assert.ok(b.minReceived <= b.received && b.minReceived === b.minOut - n.levyOn(b.minOut, bps));
  }
});

test("disclosure states the exact rates and where they apply", () => {
  const d = n.feeDisclosure({ platformBps: 600, creatorBps: 100, totalBps: 700, onAnyApp: true });
  assert.match(d, /^Every trade of this token pays 6% to the platform and 1% to the creator, on any app/);
  assert.match(n.feeDisclosure({ platformBps: 100, creatorBps: 50, totalBps: 150, onAnyApp: true }), /pays 1% to the platform and 0\.5% to the creator, on any app/);
  assert.match(n.feeDisclosure(n.nearFees({ fee_bps: 100, creator_share_bps: 5000 })), /curve trade .* 0\.5% to the platform/);
});

test("Ref tx shapes: sell = one ft_transfer_call with a swap msg; buy = wrap batch", () => {
  const sell = n.refSellTx("feep.f.testnet", "wrap.testnet", "ref.testnet", 2802, 100n, 7n, "bob.testnet", true);
  assert.equal(sell.length, 1);
  assert.equal(sell[0].receiverId, "feep.f.testnet");
  assert.equal(sell[0].actions[0].methodName, "ft_transfer_call");
  assert.deepEqual(JSON.parse(sell[0].actions[0].args.msg), { actions: [{ pool_id: 2802, token_in: "feep.f.testnet", token_out: "wrap.testnet", min_amount_out: "7" }] });
  assert.equal(n.refSellTx("t", "w", "r", 1, 1n, 1n, "b", false).length, 2);
  const buy = n.refBuyTxs("feep.f.testnet", "wrap.testnet", "ref.testnet", 2802, 5n * 10n ** 23n, 9n, "bob.testnet", false);
  assert.equal(buy.length, 2);
  assert.equal(buy[0].actions[0].methodName, "storage_deposit");
  assert.deepEqual(buy[1].actions.map((a) => a.methodName), ["storage_deposit", "near_deposit", "ft_transfer_call"]);
  assert.equal(buy[1].actions[1].deposit, 5n * 10n ** 23n);
  assert.ok(buy[1].actions.reduce((g, a) => g + a.gas, 0n) <= 300n * n.TGAS);
});
