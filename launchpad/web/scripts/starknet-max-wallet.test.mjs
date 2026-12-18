// STARKPad curve pad v4's tiered max wallet in the app (lib/starknet/maxWallet.ts; docs/STARKPAD_TIERED_MAX_WALLET.md):
// the pure rules, offline. The planners against a mocked chain: scripts/starknet-curve-v4.test.mjs ("max per wallet").
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const M = await import("../lib/starknet/maxWallet.ts");
const CP = await import("../lib/starknet/curvePad.ts");
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const E18 = 10n ** 18n;
const SUPPLY = 10n ** 15n;
const ROWS = [{ fromMcap: 0n, maxBps: 200, maxTxBps: 0 }, { fromMcap: 114_000n * E18, maxBps: 150, maxTxBps: 0 }, { fromMcap: 570_000n * E18, maxBps: 10_000, maxTxBps: 0 }];

test("defaults are the owner's: 2% to $10K, 1.5% to $50K, then no limit; bounds 0.5%..100%, 4 rows, 120 s hold", () => {
  assert.deepEqual(M.DEFAULT_TIERS_USD, [{ fromUsd: 0, pct: 2 }, { fromUsd: 10_000, pct: 1.5 }, { fromUsd: 50_000, pct: 100 }]);
  assert.equal(M.MW_MAX_TIERS, 4);
  assert.equal(M.MW_MIN_BPS, 50);
  assert.equal(M.MW_HOLD_SECS, 120);
  assert.ok(M.MW_HORIZON_SECS < M.MW_HOLD_SECS);
});

test("caps and market cap: exact integer math, matching the pad", () => {
  assert.equal(M.capOfBps(200), SUPPLY * 2n / 100n);
  assert.equal(M.capOfBps(150), SUPPLY * 15n / 1000n);
  assert.equal(M.capOfBps(50), SUPPLY / 200n);
  assert.equal(M.capOfBps(10_000), 0n, "100% = no limit");
  const c = CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50);
  assert.equal(M.curveMcapRaw(c.virtualQuoteReserves, c.virtualTokenReserves), c.virtualQuoteReserves * SUPPLY / c.virtualTokenReserves);
  assert.equal(M.curveMcapRaw(1n, 0n), 0n);
});

test("USD rows become STRK thresholds at one price; no price = no rows", () => {
  assert.deepEqual(M.tiersFromUsd(M.DEFAULT_TIERS_USD, 0.1), [{ fromMcap: 0n, maxBps: 200, maxTxBps: 0 }, { fromMcap: 100_000n * E18, maxBps: 150, maxTxBps: 0 }, { fromMcap: 500_000n * E18, maxBps: 10_000, maxTxBps: 0 }]);
  assert.deepEqual(M.tiersFromUsd([{ fromUsd: 0, pct: 2, txPct: 0.5 }], 0.1), [{ fromMcap: 0n, maxBps: 200, maxTxBps: 50 }]);
  assert.equal(M.tiersFromUsd(M.DEFAULT_TIERS_USD, 0), null);
  assert.equal(M.tiersFromUsd(M.DEFAULT_TIERS_USD, NaN), null);
});

test("row problems: exactly what the pad refuses", () => {
  assert.equal(M.tierRowsProblem(ROWS), null);
  assert.equal(M.tierRowsProblem([]), null, "no rows = off");
  assert.match(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 49 }]), /0\.5% to 100%/);
  assert.equal(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 50 }]), null);
  assert.equal(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 10_000 }]), null);
  assert.match(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 10_001 }]), /0\.5% to 100%/);
  assert.match(M.tierRowsProblem([{ fromMcap: 1n, maxBps: 200 }]), /first row starts at 0/);
  assert.match(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 200 }, { fromMcap: 0n, maxBps: 100 }]), /higher than the row above/);
  assert.ok(M.tierRowsProblem(Array.from({ length: 5 }, (_, i) => ({ fromMcap: BigInt(i), maxBps: 200 }))));
  assert.deepEqual(M.checkMaxWalletBody(undefined), { value: [] });
  assert.match(M.checkMaxWalletBody("2%").error, /a list/);
  assert.match(M.checkMaxWalletBody([{ fromMcap: "x", maxBps: 200 }]).error, /isn't a number/);
  assert.deepEqual(M.checkMaxWalletBody([{ fromMcap: "0", maxBps: 200 }]).value, [{ fromMcap: 0n, maxBps: 200, maxTxBps: 0 }]);
  // max per buy: 0 = the row's max wallet; else 0.5%..that row's max wallet
  assert.equal(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 200, maxTxBps: 50 }]), null);
  assert.equal(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 200, maxTxBps: 200 }]), null);
  assert.match(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 200, maxTxBps: 201 }]), /Max per buy/);
  assert.match(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 200, maxTxBps: 49 }]), /Max per buy/);
  assert.equal(M.tierRowsProblem([{ fromMcap: 0n, maxBps: 10_000, maxTxBps: 300 }]), null, "a per-buy cap with no wallet cap");
});

test("calldata: Span<WalletTier> = [len, (from.low, from.high, max_bps, max_tx_bps)...]", () => {
  assert.deepEqual(M.tiersCalldata([]), ["0x0"]);
  const cd = M.tiersCalldata([{ fromMcap: 0n, maxBps: 200 }, { fromMcap: (1n << 128n) + 5n, maxBps: 150, maxTxBps: 50 }]);
  assert.deepEqual(cd, ["0x2", "0x0", "0x0", "0xc8", "0x0", "0x5", "0x1", "0x96", "0x32"]);
});

test("the start tier: the highest row the opening market cap already reaches (equal counts as reached)", () => {
  assert.equal(M.startTier(ROWS, 0n), 0);
  assert.equal(M.startTier(ROWS, 114_000n * E18 - 1n), 0);
  assert.equal(M.startTier(ROWS, 114_000n * E18), 1);
  assert.equal(M.startTier(ROWS, 10n ** 30n), 2);
});

const felts = (o) => {
  const u = (v) => ["0x" + (v & ((1n << 128n) - 1n)).toString(16), "0x" + (v >> 128n).toString(16)];
  return ["0x" + o.tiers.toString(16), "0x" + o.tier.toString(16), "0x" + o.maxBps.toString(16), ...u(o.maxTokens), ...u(o.mcap), "0x" + o.pendingTier.toString(16), "0x" + o.pendingAt.toString(16), ...u(o.pendingMaxTokens), o.removed ? "0x1" : "0x0",
    "0x" + o.maxTxBps.toString(16), ...u(o.maxTxTokens), ...u(o.pendingMaxTxTokens)];
};
const S = (x = {}) => ({ tiers: 3, tier: 0, maxBps: 200, maxTokens: M.capOfBps(200), mcap: 50_000n * E18, pendingTier: 0, pendingAt: 0, pendingMaxTokens: 0n, removed: false, maxTxBps: 200, maxTxTokens: M.capOfBps(200), pendingMaxTxTokens: 0n, ...x });

test("status decode: 17 felts (the Cairo struct's Serde) round-trip; short answers throw (never read as 'no rule')", () => {
  assert.equal(felts(S()).length, 17);
  assert.equal(M.MW_STATUS_FELTS, 17);
  assert.deepEqual(M.decodeStatus(felts(S())), S());
  assert.throws(() => M.decodeStatus(felts(S()).slice(0, 16)));
  assert.throws(() => M.decodeStatus(["0x0"]));
  assert.deepEqual(M.decodeTiers(M.tiersCalldata(ROWS)), ROWS);
  assert.deepEqual(M.statusFromWire(M.statusToWire(S())), S());
});

test("effective cap: now, a looser pending tier ignored, a stricter one within the horizon applies", () => {
  const now = 1_000;
  const c2 = M.capOfBps(200), c15 = M.capOfBps(150);
  const pick = (r) => ({ cap: r.cap, txCap: r.txCap, tightening: r.tightening, changesAt: r.changesAt });
  assert.deepEqual(pick(M.effectiveCap(S(), now)), { cap: c2, txCap: c2, tightening: false, changesAt: null });
  assert.deepEqual(M.effectiveCap(S(), now), { cap: c2, txCap: c2, tightening: false, changesAt: null, bps: 200, txBps: 200, tier: 0 });
  assert.deepEqual(pick(M.effectiveCap(S({ removed: true }), now)), { cap: null, txCap: null, tightening: false, changesAt: null });
  assert.deepEqual(pick(M.effectiveCap(S({ tiers: 0 }), now)), { cap: null, txCap: null, tightening: false, changesAt: null });
  const tight = S({ pendingTier: 1, pendingAt: now + 60, pendingMaxTokens: c15, pendingMaxTxTokens: c15 });
  assert.deepEqual(pick(M.effectiveCap(tight, now)), { cap: c15, txCap: c15, tightening: true, changesAt: now + 60 });
  assert.deepEqual(M.effectiveCap(tight, now, ROWS), { cap: c15, txCap: c15, tightening: true, changesAt: now + 60, bps: 150, txBps: 150, tier: 1 });
  assert.deepEqual(pick(M.effectiveCap({ ...tight, pendingAt: now + 119 }, now)), { cap: c2, txCap: c2, tightening: false, changesAt: now + 119 });
  const loose = S({ tier: 1, maxBps: 150, maxTokens: c15, maxTxTokens: c15, pendingTier: 2, pendingAt: now + 10, pendingMaxTokens: 0n, pendingMaxTxTokens: 0n });
  assert.deepEqual(pick(M.effectiveCap(loose, now)), { cap: c15, txCap: c15, tightening: false, changesAt: null });
  assert.deepEqual(pick(M.effectiveCap(loose, now, ROWS)), { cap: c15, txCap: c15, tightening: false, changesAt: null });
  // only the per-buy cap tightens at the boundary: counted, the wallet cap stays
  const txOnly = S({ pendingTier: 1, pendingAt: now + 30, pendingMaxTokens: c2, pendingMaxTxTokens: M.capOfBps(50) });
  assert.deepEqual(pick(M.effectiveCap(txOnly, now)), { cap: c2, txCap: M.capOfBps(50), tightening: true, changesAt: now + 30 });
  // one buy's room: the smaller of the wallet room and the per-buy cap
  assert.equal(M.buyRoom(100n, 30n, 50n), 30n);
  assert.equal(M.buyRoom(100n, 80n, 50n), 50n);
  assert.equal(M.buyRoom(null, 30n, 999n), 30n);
  assert.equal(M.buyRoom(null, null, 0n), null);
  assert.equal(M.roomUnder(100n, 30n), 70n);
  assert.equal(M.roomUnder(100n, 130n), 0n, "already over: 0, never negative");
  assert.equal(M.roomUnder(null, 5n), null);
});

test("the buy box view: unread = known false (the buy waits); no rule = inactive; cap, room, next rows", () => {
  assert.equal(M.maxWalletView(undefined, 0n, 0.1).active, false);
  const un = M.maxWalletView(null, 0n, 0.1);
  assert.equal(un.active, true);
  assert.equal(un.known, false);
  const wire = { rows: ROWS.map((r) => ({ fromMcap: String(r.fromMcap), maxBps: r.maxBps })), status: M.statusToWire(S()), chainNow: 1_000 };
  const v = M.maxWalletView(wire, 5n * 10n ** 12n, 0.1);
  assert.equal(v.cap, M.capOfBps(200));
  assert.equal(v.room, M.capOfBps(200) - 5n * 10n ** 12n);
  assert.equal(v.bps, 200);
  assert.equal(Math.round(v.untilUsd), 11_400);
  assert.deepEqual(v.next.map((r) => r.bps), [150, 10_000]);
  assert.equal(Math.round(v.next[0].toUsd), 57_000);
  assert.equal(M.maxWalletView(wire, null, 0.1).room, null, "unread balance: room unknown");
  // a 0.5% per-buy cap under the 2% wallet cap: one buy's room is the per-buy cap
  const txw = { rows: M.rowsToWire([{ fromMcap: 0n, maxBps: 200, maxTxBps: 50 }]), status: M.statusToWire(S({ tiers: 1, maxTxBps: 50, maxTxTokens: M.capOfBps(50) })), chainNow: 1_000 };
  const tv = M.maxWalletView(txw, 0n, 0.1);
  assert.equal(tv.txCap, M.capOfBps(50));
  assert.equal(tv.txBps, 50);
  assert.equal(tv.room, M.capOfBps(50));
  // no wallet cap, a per-buy cap only: still active
  const only = { rows: M.rowsToWire([{ fromMcap: 0n, maxBps: 10_000, maxTxBps: 300 }]), status: M.statusToWire(S({ tiers: 1, maxBps: 10_000, maxTokens: 0n, maxTxBps: 300, maxTxTokens: M.capOfBps(300) })), chainNow: 1_000 };
  const ov = M.maxWalletView(only, 10n ** 14n, 0.1);
  assert.equal(ov.active, true);
  assert.equal(ov.cap, null);
  assert.equal(ov.room, M.capOfBps(300));
  const removed = { ...wire, status: M.statusToWire(S({ removed: true, maxTokens: 0n })) };
  assert.equal(M.maxWalletView(removed, 0n, 0.1).active, false);
});

test("Buy the maximum: the STRK found never buys more than the room", () => {
  const c = CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50);
  const fees = { protocolBps: 100, creatorBps: 30, premiumBps: 0 };
  const tokensFor = (x) => CP.buyExactInBreakdown(c, x, fees).tokens;
  const room = M.capOfBps(200);
  const x = M.strkForRoom(tokensFor, room, 100_000n * E18);
  assert.ok(x > 0n);
  assert.ok(tokensFor(x) <= room);
  assert.ok(tokensFor(x) > (room * 98n) / 100n, "close to the cap, not a token-sized step");
  assert.equal(M.strkForRoom(tokensFor, 0n, E18), 0n);
});

test("opening buys: the creator and bundle wallets are checked per wallet at the start tier; exempt skipped", () => {
  const cap = M.capOfBps(200);
  assert.equal(M.openingBuysProblem([], 0n, [{ to: "0x1", tokens: cap * 9n }]), null);
  assert.equal(M.openingBuysProblem(ROWS, 0n, [{ to: "0x1", tokens: cap }]), null, "exactly the cap passes");
  assert.deepEqual(M.openingBuysProblem(ROWS, 0n, [{ to: "0x1", tokens: cap }, { to: "0x01", tokens: 1n }]), { to: "0x1", tokens: cap + 1n, cap });
  assert.equal(M.openingBuysProblem(ROWS, 0n, [{ to: "0x5", tokens: cap * 2n }], ["0x05"]), null);
  assert.equal(M.openingBuysProblem([{ fromMcap: 0n, maxBps: 10_000 }], 0n, [{ to: "0x1", tokens: SUPPLY }]), null);
  // max per buy: each opening buy on its own
  const tx = M.capOfBps(50);
  assert.deepEqual(M.openingBuysProblem([{ fromMcap: 0n, maxBps: 200, maxTxBps: 50 }], 0n, [{ to: "0x1", tokens: tx + 1n }]), { to: "0x1", tokens: tx + 1n, cap: tx, perBuy: true });
  assert.equal(M.openingBuysProblem([{ fromMcap: 0n, maxBps: 200, maxTxBps: 50 }], 0n, [{ to: "0x1", tokens: tx }, { to: "0x1", tokens: tx }]), null);
});

test("revert mapping: the pad's short string or its felt becomes the plain sentence", () => {
  assert.ok(M.isMaxWalletRevert("Execution failed: 'MAX_WALLET_EXCEEDED'"));
  const hex = "0x" + Buffer.from("MAX_WALLET_EXCEEDED").toString("hex");
  assert.ok(M.isMaxWalletRevert(`Failure reason: ${hex} ('MAX...')`));
  assert.ok(M.isMaxWalletRevert(`reason ${hex.toUpperCase().replace("0X", "0x")}`));
  assert.ok(!M.isMaxWalletRevert("MAX_BUY_EXCEEDED"));
  assert.ok(M.isMaxWalletRevert("'MAX_TX_EXCEEDED'"));
  assert.equal(M.maxWalletRevertText("'MAX_TX_EXCEEDED'"), M.MAX_TX_REVERT_TEXT);
  assert.equal(M.maxWalletRevertText("0x" + Buffer.from("MAX_TX_EXCEEDED").toString("hex")), M.MAX_TX_REVERT_TEXT);
  assert.equal(M.maxWalletRevertText("'MAX_WALLET_EXCEEDED'"), M.MAX_WALLET_REVERT_TEXT);
  assert.equal(M.maxWalletRevertText("OTHER"), null);
  assert.ok(!M.isMaxWalletRevert(undefined));
  assert.match(M.MAX_WALLET_REVERT_TEXT, /Buy the maximum/);
});

test("labels: percent, short USD, unknown = '-', the review summary", () => {
  assert.equal(M.pctOfBps(200), "2%");
  assert.equal(M.pctOfBps(150), "1.5%");
  assert.equal(M.usdShort(10_000), "$10K");
  assert.equal(M.usdShort(null), "-");
  assert.equal(M.tierSummary(M.tiersFromUsd(M.DEFAULT_TIERS_USD, 0.1), 0.1), "2% until $10K, 1.5% until $50K, then no limit");
  assert.equal(M.tierSummary([], 0.1), "Off");
  assert.equal(M.tierSummary([{ fromMcap: 0n, maxBps: 300 }], 0.1), "3% until graduation");
  assert.equal(M.tierSummary([{ fromMcap: 0n, maxBps: 300, maxTxBps: 100 }], 0.1), "3% (1% per buy) until graduation");
  assert.equal(M.tokens6(20_000_000_000_000n), "20,000,000");
});

test("the launch form: defaults preview, off sends nothing, bad rows and no price block", () => {
  const mcap0 = 4_000n * E18;
  const on = M.maxWalletFormOut(true, M.DEFAULT_TIERS_USD, 0.1, mcap0);
  assert.equal(on.error, null);
  assert.equal(on.rows.length, 3);
  assert.deepEqual(on.start, { tokens: M.capOfBps(200), bps: 200, txTokens: M.capOfBps(200), txBps: 200 });
  assert.deepEqual(M.maxWalletFormOut(true, [{ fromUsd: 0, pct: 2, txPct: 1 }], 0.1, mcap0).start, { tokens: M.capOfBps(200), bps: 200, txTokens: M.capOfBps(100), txBps: 100 });
  assert.match(M.maxWalletFormOut(true, [{ fromUsd: 0, pct: 2, txPct: 3 }], 0.1, mcap0).error.key, /Max per buy/);
  assert.deepEqual(M.maxWalletFormOut(false, M.DEFAULT_TIERS_USD, 0.1, mcap0), { rows: [], parsed: [], error: null, start: null });
  assert.equal(M.maxWalletFormOut(true, M.DEFAULT_TIERS_USD, 0, mcap0).error.key, M.MW_FORM_TEXT.noPrice);
  assert.match(M.maxWalletFormOut(true, [{ fromUsd: 0, pct: 0.4 }], 0.1, mcap0).error.key, /0\.5% to 100%/);
  assert.match(M.maxWalletFormOut(true, [{ fromUsd: 0, pct: 2 }, { fromUsd: NaN, pct: 1 }], 0.1, mcap0).error.key, /higher than the row above/);
  assert.match(M.maxWalletFormOut(true, [{ fromUsd: 0, pct: 2 }, { fromUsd: 5, pct: 1 }, { fromUsd: 5, pct: 1 }], 0.1, mcap0).error.key, /higher than the row above/);
  // opening above the second row: the start tier is the second
  assert.equal(M.maxWalletFormOut(true, M.DEFAULT_TIERS_USD, 0.1, 200_000n * E18).start.bps, 150);
});

test("calldata gate: no rows = the create call exactly as before; rows = create_with_limits", () => {
  const input = { name: "A", symbol: "A", metadataUri: "u", quote: CP.CURVE.quote, salt: "0x5", virtualQuote: BigInt(CP.CURVE.defaultVirtualQuote), launchFeeBps: 0, launchFeeWindow: 0, maxBuyBps: 0, maxBuyWindow: 0, allowlistWindow: 0, terms: { protocolFeeBps: 100, creatorFeeBps: 30, lpCreatorShareBps: 10_000 }, allowlist: [] };
  assert.deepEqual(CP.createCall("0x123", input, [], []), CP.createCall("0x123", input));
  assert.equal(CP.createCall("0x123", input).entry_point, "create");
  const w = CP.createCall("0x123", input, [], ROWS);
  assert.equal(w.entry_point, "create_with_limits");
  assert.deepEqual(w.calldata, [...CP.createCalldata(input), "0x0", ...M.tiersCalldata(ROWS)]);
});

test("wiring: every curve buy surface shows the notice and blocks over-cap or unread buys; v4 only; copy rules", () => {
  const trade = read("components/starknet/curve/CurveTrade.tsx");
  assert.match(trade, /<MaxWalletNotice /);
  assert.match(trade, /mwBlocked \|\| mwOver/);
  assert.match(trade, /re-checked at confirm/);
  // reverts read through maxWalletRevertText (max per wallet AND max per buy), which wraps isMaxWalletRevert
  assert.match(trade, /maxWalletRevertText\(/);
  const bulk = read("components/starknet/curve/BulkBuy.tsx");
  assert.match(bulk, /running \|\| mwBlocked/);
  const launch = read("components/starknet/curve/CurveLaunch.tsx");
  assert.match(launch, /\{cfg\?\.v4 && <MaxWalletBox /);
  assert.match(launch, /mwOut\?\.rows\.length \? \{ maxWallet: mwOut\.rows \}/);
  assert.match(read("components/starknet/curve/CurveBoard.tsx"), /<MaxWalletBadge bps=\{l\.maxWalletBps\}/);
  assert.match(read("app/(site)/starknet/curve/[token]/page.tsx"), /<MaxWalletBadge bps=\{badgeBpsOf\(d\.maxWallet\)\}/);
  assert.match(read("lib/starknet/signPolicy.ts"), /"create_with_limits", "open_max_wallet"/);
  for (const f of ["components/starknet/curve/MaxWallet.tsx", "lib/starknet/maxWallet.ts", "docs/../../docs/STARKPAD_TIERED_MAX_WALLET.md"]) {
    let s;
    try { s = read(f); } catch { continue; }
    assert.ok(!/[–—]/.test(s), `${f}: no en/em dashes`);
    assert.ok(!/\p{Extended_Pictographic}/u.test(s), `${f}: no emojis`);
  }
});

test("audit L1: three default rows, $10K then $50K crossed within 120 s: the middle 1.5% row counts though the pad names only the open one", () => {
  // the pad's views (curve_pad_v4.cairo max_wallet_status) at each moment of tests/test_v4_max_wallet.cairo
  // m_audit_a_a_middle_tier_confirms_while_a_higher_one_is_pending: $10K crossed at T, $50K at T + 50
  const T = 1_800_000_000, c2 = M.capOfBps(200), c15 = M.capOfBps(150);
  const at60 = S({ tier: 0, pendingTier: 2, pendingAt: T + 170, pendingMaxTokens: 0n, pendingMaxTxTokens: 0n });
  // before the fix (status only): 2%, and a 1.9% buy reverts MAX_WALLET_EXCEEDED between T + 120 and T + 170
  assert.equal(M.effectiveCap(at60, T + 60).cap, c2);
  // with the rows: the strictest row between the confirmed tier and the pending one
  const e = M.effectiveCap(at60, T + 60, ROWS);
  assert.deepEqual([e.cap, e.txCap, e.tightening, e.bps, e.tier, e.changesAt], [c15, c15, true, 150, 1, T + 170]);
  // the buy box sizes for 1.5% and names it
  const wire = { rows: M.rowsToWire(ROWS), status: M.statusToWire(at60), chainNow: T + 60 };
  const v = M.maxWalletView(wire, 0n, 0.1);
  assert.deepEqual([v.cap, v.bps, v.tier, v.tightening, v.room], [c15, 150, 1, true, c15]);
  assert.deepEqual(v.next.map((r) => r.bps), [10_000]);
  // T + 120: tier 1 confirmed, the open tier still pending: 1.5% (the looser pending row is ignored)
  const at120 = S({ tier: 1, maxBps: 150, maxTokens: c15, maxTxBps: 150, maxTxTokens: c15, pendingTier: 2, pendingAt: T + 170, pendingMaxTokens: 0n, pendingMaxTxTokens: 0n });
  const e2 = M.effectiveCap(at120, T + 120, ROWS);
  assert.deepEqual([e2.cap, e2.tightening, e2.bps], [c15, false, 150]);
  // T + 170: open
  const at170 = S({ tier: 2, maxBps: 10_000, maxTokens: 0n, maxTxBps: 10_000, maxTxTokens: 0n, pendingTier: 0 });
  assert.equal(M.effectiveCap(at170, T + 170, ROWS).cap, null);
  // four rows, the stricter middle one is the second of two in between: the strictest wins
  const four = [{ fromMcap: 0n, maxBps: 300 }, { fromMcap: 1n, maxBps: 200 }, { fromMcap: 2n, maxBps: 100, maxTxBps: 50 }, { fromMcap: 3n, maxBps: 10_000 }];
  const s4 = S({ tier: 0, maxBps: 300, maxTokens: M.capOfBps(300), maxTxBps: 300, maxTxTokens: M.capOfBps(300), pendingTier: 3, pendingAt: T + 500, pendingMaxTokens: 0n, pendingMaxTxTokens: 0n });
  const e4 = M.effectiveCap(s4, T, four);
  assert.deepEqual([e4.cap, e4.txCap, e4.bps, e4.txBps, e4.tier], [M.capOfBps(100), M.capOfBps(50), 100, 50, 2]);
});

test("audit L3: Buy the maximum aims under the room (0.2%, at least 1 token) so a dusting transfer can't revert it", () => {
  assert.equal(M.roomBuffer(M.capOfBps(200)), M.capOfBps(200) / 500n);
  assert.equal(M.roomBuffer(10n ** 6n), 10n ** 6n, "at least one whole token");
  const c = CP.initialCurve(BigInt(CP.CURVE.defaultVirtualQuote), 50);
  const fees = { protocolBps: 100, creatorBps: 30, premiumBps: 0 };
  const tokensFor = (x) => CP.buyExactInBreakdown(c, x, fees).tokens;
  const room = M.capOfBps(200);
  const x = M.strkForRoom(tokensFor, room, 100_000n * E18);
  assert.ok(tokensFor(x) <= room - M.roomBuffer(room), "inside the buffer");
  assert.ok(tokensFor(x) + 10n ** 6n <= room, "1 token of dust still fits");
  assert.equal(M.strkForRoom(tokensFor, 10n ** 6n, E18), 0n, "a room no bigger than the buffer: nothing");
  // the buy box re-checks at confirm: the server re-plans (balance_of read again) and the balance is refreshed
  const box = read("components/starknet/curve/CurveTrade.tsx");
  assert.match(box, /setBusy\("quote"\);\s*void bal\.refresh\(\);\s*const fresh = await postJson/);
  assert.match(read("lib/server/starknet/curve.ts"), /effectiveCap\(st, now, rowsFromWire\(mw\.rows\)\)[\s\S]*balance_of", \[taker\]/);
});

test("audit CI-5: tiersCalldata / decodeTiers / decodeStatus = the Cairo Serde fixture snforge checks (tests/fixtures/max_wallet_serde.txt)", () => {
  const f = read("cairo/starkpad_curve/tests/fixtures/max_wallet_serde.txt").trim().split("\n").map((x) => BigInt(x.trim()));
  assert.equal(f.length, 13 + M.MW_STATUS_FELTS);
  const rows = [{ fromMcap: 0n, maxBps: 200, maxTxBps: 0 }, { fromMcap: 114_000n * E18, maxBps: 150, maxTxBps: 50 }, { fromMcap: (3n << 128n) + 7n, maxBps: 10_000, maxTxBps: 0 }];
  assert.deepEqual(M.tiersCalldata(rows).map((x) => BigInt(x)), f.slice(0, 13));
  assert.deepEqual(M.decodeTiers(f.slice(0, 13).map((x) => "0x" + x.toString(16))), rows);
  const st = M.decodeStatus(f.slice(13).map((x) => "0x" + x.toString(16)));
  assert.deepEqual(st, { tiers: 3, tier: 1, maxBps: 150, maxTokens: M.capOfBps(150), mcap: (5n << 128n) + 4660n, pendingTier: 2, pendingAt: 1_800_000_170, pendingMaxTokens: 0n, removed: false,
    maxTxBps: 50, maxTxTokens: M.capOfBps(50), pendingMaxTxTokens: 0n });
});

test("C3 wording: the cap is what a wallet can BUY from the curve, never what it can hold", () => {
  const keys = JSON.parse(read("lib/i18n/dict/keys.json"));
  const mwText = read("components/starknet/curve/MaxWallet.tsx") + read("components/starknet/curve/BulkBuy.tsx") + read("lib/starknet/maxWallet.ts");
  assert.doesNotMatch(mwText, /can hold up to|one wallet can hold|over the token's max per wallet/);
  for (const k of ["Max a wallet can buy from the curve: {pct} of supply ({tokens} {symbol}) until graduation.", "At launch, the max a wallet can buy from the curve is {tokens} tokens ({pct}).", M.MAX_WALLET_REVERT_TEXT]) assert.ok(keys.includes(k), k);
  // "can hold" is the POOL wording (v8 tiers check every arrival, transfers included); it never reaches the curve
  assert.doesNotMatch(mwText, /wallet can hold/i);
  const v8 = ["components/starknet/v8/LaunchV8.tsx", "components/starknet/v8/DashboardV8.tsx", "components/starknet/v8/NoticesV8.tsx", "lib/starknet/launcherV8/rules.ts"].map(read).join("\n");
  for (const k of keys.filter((k) => /wallet can hold/i.test(k))) assert.ok(v8.includes(JSON.stringify(k).slice(1, -1)), `"${k}" is used outside the v8 pool screens`);
});
