// lib/feeFlow.ts: one trade's fee split, as a share of the trade.
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) { return s === "./bridge/fee" && c.parentURL?.includes("/lib/") ? n("./bridge/fee.ts", c) : n(s, c); } });
const { feeFlow, bpsPct } = await import("../lib/feeFlow.ts");

test("pool fee 2% with a 1% creator tax, half to holders, plus a 0.4% app fee", () => {
  const f = feeFlow({ totalBps: 200, creatorBps: 100, holdersBpsOfTax: 5_000, appFeeBps: 40 });
  assert.equal(f.totalBps, 240);
  assert.equal(f.creator, 50);
  assert.equal(f.holders, 50);
  assert.equal(f.referrers, 8); // 20% of the app fee, out of the platform's share
  assert.equal(f.platform, 100 + 40 - 8);
  assert.equal(f.creator + f.holders + f.platform + f.referrers, f.totalBps);
});

test("unread holders share is flagged, never silently zero; bad input clamps", () => {
  const f = feeFlow({ totalBps: 100, creatorBps: 300, holdersBpsOfTax: null });
  assert.equal(f.holdersKnown, false);
  assert.equal(f.creator, 100); // the tax can't exceed the fee
  assert.equal(f.platform, 0);
  assert.equal(feeFlow({ totalBps: NaN, creatorBps: -5 }).totalBps, 0);
});

test("percent labels", () => {
  assert.equal(bpsPct(100), "1%");
  assert.equal(bpsPct(25), "0.25%");
  assert.equal(bpsPct(150), "1.5%");
  assert.equal(bpsPct(0.5), "<0.01%");
  assert.equal(bpsPct(0), "0%");
  assert.equal(bpsPct(1030), "10.3%");
});
