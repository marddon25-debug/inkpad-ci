// STARKPad v7 "Pay out fees" + burn progress (2026-12-09 owner: a button to run buyback-and-burn, one to pay out the
// dividends, the marketing wallet and the creator fees, and the burn progress). The preview must be the locker's own
// split to the raw unit (cairo/starkpad/src/buyback_locker.cairo `split`, vectors from tests/test_buyback_unit.cairo).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(WEB + p, "utf8");
const P = await import("../lib/starknet/feePayout.ts");
const Q128 = 1n << 128n;

test("payout preview = the locker's split (Cairo vector split_adds_up_and_pays_buyback)", () => {
  const fee = (300n * Q128) / 10000n;
  const q = 3_000_000_000_000_000_000n, t = 7_000_000n;
  const s = P.collectSplitV7(q, t, fee, 100, 100, 5000, 3000, 3000, 0);
  assert.equal(s.qPlatform + s.qTax + s.qHolders + s.qBuyback + s.qCreator, q);
  assert.equal(s.tPlatform + s.tTax + s.tBurn + s.tCreator, t);
  assert.ok(s.qPlatform * 3n <= q && s.qPlatform * 3n + 3n >= q);
  const base = q - s.qPlatform - s.qTax;
  assert.equal(s.qHolders, (base * 3000n) / 10000n);
  assert.equal(s.qCreator, (base * 4000n) / 10000n);
  assert.equal(s.qBuyback, base - (base * 3000n) / 10000n - (base * 4000n) / 10000n);
  assert.equal(s.tTaxBurn, s.tTax / 2n);
  const tb = t - s.tPlatform - s.tTax;
  assert.equal(s.tBurn, tb - (tb * 4000n) / 10000n);
});

test("no buyback share: the dust goes to holders (Cairo vector split_without_buyback_is_v6)", () => {
  const s = P.collectSplitV7(1_000_000n, 0n, (200n * Q128) / 10000n, 100, 0, 0, 2500, 0, 0);
  assert.equal(s.qBuyback, 0n);
  assert.equal(s.qHolders + s.qCreator + s.qPlatform, 1_000_000n);
});

test("with a marketing share every raw unit is accounted for, both sides", () => {
  for (const [q, t] of [[999_999_999_999_999_997n, 123_456_789n], [7n, 3n], [0n, 0n]]) {
    const s = P.collectSplitV7(q, t, (250n * Q128) / 10000n, 50, 80, 2500, 3000, 2000, 1500);
    assert.equal(s.qPlatform + s.qTax + s.qHolders + s.qBuyback + s.qMarketing + s.qCreator, q);
    assert.equal(s.tPlatform + s.tTax + s.tBurn + s.tMarketing + s.tCreator, t);
    assert.ok(s.tTaxBurn <= s.tTax && s.qBuyback >= 0n && s.tBurn >= 0n);
  }
  assert.equal(P.collectSplitV7(1n, 1n, 0n, 0, 0, 0, 3000, 3000, 0), null, "zero pool fee");
  assert.equal(P.collectSplitV7(1n, 1n, Q128, 0, 0, 0, 6000, 3000, 2000), null, "shares above 100%");
});

test("Pay out fees: claim_marketing only when the marketing wallet will be owed (it reverts on nothing)", () => {
  const L = "0x0123", none = { quote: 0n, token: 0n };
  const s = P.collectSplitV7(1_000_000n, 1_000n, (200n * Q128) / 10000n, 100, 0, 0, 3000, 3000, 1000);
  assert.deepEqual(P.payoutCalls(L, 7n, s, 0, none).map((c) => c.entry_point), ["collect"], "no marketing share");
  assert.deepEqual(P.payoutCalls(L, 7n, s, 1000, none).map((c) => c.entry_point), ["collect", "claim_marketing"]);
  const zero = P.collectSplitV7(0n, 0n, (200n * Q128) / 10000n, 100, 0, 0, 3000, 3000, 1000);
  assert.deepEqual(P.payoutCalls(L, 7n, zero, 1000, none).map((c) => c.entry_point), ["collect"], "nothing owed, nothing coming");
  assert.deepEqual(P.payoutCalls(L, 7n, zero, 1000, { quote: 5n, token: 0n }).map((c) => c.entry_point), ["collect", "claim_marketing"], "owed from before");
  const c = P.payoutCalls(L, 7n, s, 1000, none);
  assert.equal(c[0].contract_address, "0x123");
  assert.deepEqual(c[1].calldata, ["0x7"]);
});

test("burn progress: share of the supply, tiny burns visible, unknown is '-'", () => {
  assert.equal(P.burnPct(25n, 100n), 25);
  assert.equal(P.fmtBurnPct(P.burnPct(25n, 100n)), "25.00%");
  assert.equal(P.fmtBurnPct(P.burnPct(1n, 10n ** 27n)), "<0.01%");
  assert.equal(P.fmtBurnPct(P.burnPct(5n, 0n)), "-");
  assert.equal(P.fmtBurnPct(P.burnPct(0n, 100n)), "0.00%");
});

test("wiring: the rewards read carries burns and the payout; the card shows both buttons and the burn bar", () => {
  const r = read("lib/server/starknet/rewards.ts");
  assert.match(r, /snCall\(token, "total_supply"\)/);
  assert.match(r, /snCall\(token, "balance_of", \["0xdead"\]\)/);
  assert.match(r, /snCall\(locker, "marketing_owed", \[id\]\)/);
  assert.match(r, /collectSplitV7\(/);
  assert.match(r, /payout: payoutCalls\(locker, id, payS, v7Split\.marketingBps, owedM\)/);
  const c = read("components/starknet/RewardsCard.tsx");
  assert.match(c, /"Claim my dividends"/);
  assert.match(c, /"Pay out fees"/);
  assert.match(c, /r!\.calls\.payout \?\? r!\.calls\.collect/);
  assert.match(c, /<BurnProgress /);
  assert.match(c, /data-payout-preview/);
  assert.doesNotMatch(c, /sameAddress\(address, r\.creator\)/, "anyone may pay out: collect pays only the launch's fixed receivers");
  assert.match(read("components/starknet/BuybackRun.tsx"), /Runs on its own once \$100 or more is waiting/);
  assert.match(read("components/starknet/BurnProgress.tsx"), /role="progressbar"/);
});
