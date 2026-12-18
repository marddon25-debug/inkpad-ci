// Callouts core (lib/account/callouts.ts): one active call per token per user, the daily limit, peak
// tracking from trade prints, and the caller leaderboard (unread prices never count as 0%).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const c = await import("../lib/account/callouts.ts");

const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const T1 = "0x1111111111111111111111111111111111111111";
const T2 = "0x2222222222222222222222222222222222222222";
const T0 = 1_760_000_000_000;
const call = (o) => ({ id: Math.random().toString(16), caller: A, chain: "arc-mainnet", token: T1, symbol: "ONE", name: "One", note: "", at: T0, entryPriceUsd: 1, entryMcapUsd: 1e9, peakPriceUsd: 1, peakAt: T0, ...o });

test("one active call per token per user; closed calls don't block; tokens are case-insensitive", () => {
  const mine = [call({})];
  assert.match(c.checkNewCall(mine, "arc-mainnet", T1.toUpperCase().replace("0X", "0x"), T0 + 1000), /already have an active call/);
  assert.equal(c.checkNewCall(mine, "arc-mainnet", T2, T0 + 1000), null);
  assert.equal(c.checkNewCall([call({ closedAt: T0 + 5, exitPriceUsd: 2 })], "arc-mainnet", T1, T0 + 1000), null);
});

test("daily limit counts the last 24 h only", () => {
  const five = Array.from({ length: c.CALLS_PER_DAY }, (_, i) => call({ token: `0x${String(i + 3).repeat(40)}`, closedAt: T0 + 1, at: T0 + i }));
  assert.match(c.checkNewCall(five, "arc-mainnet", T2, T0 + 60_000), /calls a day/);
  assert.equal(c.checkNewCall(five, "arc-mainnet", T2, T0 + c.DAY_MS + 10), null);
});

test("peak = best print after the call (never before it, never below entry), frozen at close", () => {
  const x = call({ at: T0 });
  const trades = [
    { time: (T0 - 10_000) / 1000, priceUsd: 9 }, // before the call: ignored
    { time: (T0 + 10_000) / 1000, priceUsd: 3 },
    { time: (T0 + 20_000) / 1000, priceUsd: 2 },
  ];
  assert.equal(c.peakSince(x, trades, 2.5).price, 3);
  assert.equal(c.peakSince(x, [], 0.5).price, 1); // only fell: peak stays at entry (0%)
  const closed = call({ at: T0, closedAt: T0 + 15_000, exitPriceUsd: 2.5 });
  assert.equal(c.peakSince(closed, trades, 100).price, 3); // the 3 print is before close; current read ignored
  const v = c.viewOf(closed, { priceUsd: 100, mcapUsd: 1e11 }, trades);
  assert.equal(v.priceUsd, 2.5); // closed ROI freezes at the exit
  assert.equal(Math.round(v.roiPct), 150);
  assert.equal(Math.round(v.peakRoiPct), 200);
});

test("viewOf: a failed live read is unread, not 0%", () => {
  const v = c.viewOf(call({}), null, []);
  assert.equal(v.unread, true);
  assert.equal(v.roiPct, 0);
  const w = c.viewOf(call({}), { priceUsd: 0.5, mcapUsd: 5e8 }, []);
  assert.equal(w.unread, false);
  assert.equal(Math.round(w.roiPct), -50);
});

test("leaderboard: min calls, unread excluded from ROI, clamp, sort", () => {
  const v = (caller, roi, peak, unread = false) => ({ ...call({ caller }), roiPct: roi, peakRoiPct: peak, unread, priceUsd: 1, mcapUsd: 1 });
  const views = [
    v(A, 100, 200), v(A, -50, 10), v(A, 0, 0, true), // A: unread call ignored in avg ROI
    v(B, 10, 1e9), v(B, 10, 20), v(B, 10, 30), // B: one absurd peak gets clamped
    v("0xcccccccccccccccccccccccccccccccccccccccc", 500, 500), // only 1 call: below min
  ];
  const rows = c.leaderboard(views, { sort: "roi" });
  assert.equal(rows.length, 2);
  const a = rows.find((r) => r.caller === A);
  assert.equal(a.avgRoiPct, 25); // (100 + -50) / 2
  assert.equal(a.winRatePct, 50);
  const b = rows.find((r) => r.caller === B);
  assert.equal(Math.round(b.avgPeakRoiPct), Math.round((c.ROI_CLAMP_PCT + 20 + 30) / 3));
  assert.equal(rows[0].caller, A); // roi 25 > 10
  assert.equal(c.leaderboard(views, { sort: "peak" })[0].caller, B);
});
