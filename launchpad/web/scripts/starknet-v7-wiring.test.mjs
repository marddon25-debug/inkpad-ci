#!/usr/bin/env node
// STARKPad v7 (buyback locker) app wiring: gated by NEXT_PUBLIC_STARKPAD_BUYBACK=1 AND non-zero v7.json addresses;
// with either missing every path is v6 exactly. Pure parts only (no RPC, no wallet).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const W = await import("../lib/starknet/v7.ts");
const { V2, tokenCtorV2, tokenClassFor, isFeeLocker, STARKPAD_LOCKERS } = await import("../lib/starknet/v2.ts");
const K = await import("../lib/starknet/ekubo.ts");
const { snCollected } = await import("../lib/feeHistory.ts");

const A = (c) => "0x0" + c.repeat(62);
const CFG = { locker: A("7"), lockerClass: A("8"), tokenClass: A("9"), earlySigner: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", minBps: 100, maxBps: 600 };

test("v7Active: flag off, empty or zero addresses -> null (v6 as today)", () => {
  assert.equal(W.v7Active(CFG, false), null);
  assert.equal(W.v7Active({ ...CFG, locker: "" }, true), null);
  assert.equal(W.v7Active({ ...CFG, tokenClass: "0x0" }, true), null);
  assert.equal(W.v7Active({ ...CFG, lockerClass: "0x000" }, true), null);
  assert.deepEqual(W.v7Active(CFG, true)?.locker, CFG.locker);
});

test("this checkout: v7.json is empty, so V7 is off and nothing v6 changes", () => {
  assert.equal(W.V7, null);
  assert.equal(W.isV7Locker(CFG.locker), false);
  assert.equal(tokenClassFor(CFG.locker), V2.tokenClass);
  assert.equal(isFeeLocker(CFG.locker), false);
  assert.ok(!STARKPAD_LOCKERS.includes(CFG.locker));
  // token constructor: no early tail without v7
  const o = { protectSecs: 300, maxWalletBps: 200, maxTxBps: 100, holdersBps: 5000, locker: CFG.locker, early: { secs: 120, signer: CFG.earlySigner, capBps: 500, walletBps: 50 } };
  const base = tokenCtorV2("A", "A", 10n ** 27n, A("1"), A("2"), { ...o, early: undefined });
  assert.deepEqual(tokenCtorV2("A", "A", 10n ** 27n, A("1"), A("2"), o), base);
  assert.deepEqual(W.earlyFor(null), { secs: 0, signer: "0x0", capBps: 0, walletBps: 0 });
});

test("fee-locker launch calldata: v6 layout unchanged; v7 inserts buyback, marketing, creator, wallet after holders_bps", () => {
  const key = { token0: A("2"), token1: A("3"), fee: "0x1", tickSpacing: 1000, extension: CFG.locker };
  const p = { token: A("3"), quote: A("2"), key, initialTick: -5000, holdersBps: 2500, taxBps: 0, burnBps: 0, platformFeeBps: 100 };
  const v6 = K.feeLockerLaunchCalldata(p);
  const v7 = K.feeLockerLaunchCalldata({ ...p, split: { buybackBps: 2500, marketingBps: 2000, creatorBps: 3000, marketingWallet: "0x3a7" } });
  assert.equal(v7.length, v6.length + 4);
  const hi = v6.indexOf("0x9c4"); // holders 2500
  assert.deepEqual([...v6.slice(0, hi + 1), "0x9c4", "0x7d0", "0xbb8", "0x3a7", ...v6.slice(hi + 1)], v7);
  // no marketing: the wallet felt is 0
  const z = K.feeLockerLaunchCalldata({ ...p, holdersBps: 3000, split: { buybackBps: 3000, marketingBps: 0, creatorBps: 4000, marketingWallet: "" } });
  assert.equal(z[z.indexOf("0xfa0") + 1], "0x0");
});

test("buybackBpsFor: off under a 1% pool fee, clamped to what holders leave, default 30%", () => {
  assert.equal(W.buybackBpsFor(3000, 99), 0);
  assert.equal(W.buybackBpsFor(3000, 100), 3000);
  assert.equal(W.buybackBpsFor(9000, 200, 3000), 1000);
  assert.equal(W.buybackBpsFor(0, 200, 10000), 10000);
});

test("v7 Collected (27 felts) -> creator/platform/marketing parts; other lengths refused", () => {
  const u = (n) => ["0x" + BigInt(n).toString(16), "0x0"];
  // quote, token, plat_bps, platQ, platT, holdQ, buybackQ, mktQ, creQ, burnedT, mktT, creT, taxQ, taxT, taxBurn
  const data = ["0x64", "0xc8", "0x64", ...u(10), ...u(40), ...u(20), ...u(25), ...u(15), ...u(30), ...u(50), ...u(5), ...u(60), ...u(70), ...u(80), ...u(8)];
  assert.equal(data.length, 27);
  assert.deepEqual(snCollected("v7", ["0xsel", "0x1", "0xabc"], data), { token: "0xabc", creatorQuote: 100n, creatorToken: 132n, platformQuote: 10n, platformToken: 40n, marketingQuote: 15n, marketingToken: 5n });
  assert.equal(snCollected("v7", ["0xsel", "0x1", "0xabc"], data.slice(1)), null);
  assert.equal(snCollected("v7", ["0xsel", "0x1", "0xabc"], data.slice(4)), null); // the old 23-felt layout
});

test("Run buyback button: waits MIN_INTERVAL, needs quote to spend, anyone can press", () => {
  assert.deepEqual(W.buybackButton(null, "0", 0), { show: false, ready: false, wait: 0, reason: "" });
  const now = 1_800_000_000;
  assert.deepEqual(W.buybackButton({ pending: "5", nextAt: 0 }, "0", now), { show: true, ready: true, wait: 0, reason: "" });
  assert.deepEqual(W.buybackButton({ pending: "0", nextAt: 0 }, "7", now).ready, true); // collect first fills it
  assert.equal(W.buybackButton({ pending: "0", nextAt: 0 }, "0", now).reason, "nothing to buy back yet");
  const s = W.buybackButton({ pending: "5", nextAt: now + 125 }, "0", now);
  assert.deepEqual([s.ready, s.wait, W.fmtWait(s.wait)], [false, 125, "2:05"]);
  assert.equal(W.fmtWait(3725), "1:02:05");
  assert.equal(W.BUYBACK_GUARDS.minIntervalSec, 900);
});

test("v7 split rule (server + presets): any 5-step share 0-100, holders + buyback <= 100; v6 keeps HOLDER_SHARES", async () => {
  const P = await import("../lib/starknet/launchPresets.ts");
  for (const [h, b] of [[30, 30], [0, 100], [100, 0], [35, 65], [5, undefined]]) assert.equal(P.v7SplitError(h, b), "", `${h}/${b}`);
  assert.match(P.v7SplitError(33, 30), /holder rewards.*steps of 5/);
  assert.match(P.v7SplitError(30, 31), /buyback share.*steps of 5/);
  assert.match(P.v7SplitError(30, -5), /buyback share/);
  assert.match(P.v7SplitError(105, 0), /holder rewards/);
  assert.match(P.v7SplitError(60, 45), /at most 100%/);
  assert.match(P.v7SplitError(Number("x"), 0), /holder rewards/);
  // server source: v6 check untouched, v7-only shares refused unless the launch really is on v7
  const src = (await import("node:fs")).readFileSync(new URL("../lib/server/starknet/launch.ts", import.meta.url), "utf8");
  assert.match(src, /!\(HOLDER_SHARES as readonly number\[\]\)\.includes\(holdersPct\) && !\(V7 && isV7Share\(holdersPct\)\)/);
  assert.match(src, /if \(!useV7 && !\(HOLDER_SHARES as readonly number\[\]\)\.includes\(p\.holdersBps \/ 100\)\) throw/);
  assert.match(src, /if \(useV7 && !splitAsked\) \{ const e = v7SplitError\(p\.holdersBps \/ 100, askedPct\); if \(e\) throw bad\(e\); \}/);
});

test("preview = request: the Rewards preset's 30/30 gives the same bps the server sends, for both preview helpers", async () => {
  const P = await import("../lib/starknet/launchPresets.ts");
  const q = P.presetParams("rewards", true, [0, 25, 50, 75, 100]);
  assert.deepEqual([q.holdersPct, q.buybackPct], [30, 30]);
  for (const [tier, tax, plat] of [[100, 0, 100], [30, 0, 100], [100, 200, 50], [30, 0, 0]]) {
    const pool = tier + tax + plat;
    const sentPct = P.buybackPctFor(q.holdersPct, pool, q.buybackPct); // what LaunchForm sends as buybackPct
    const serverBps = W.buybackBpsFor(q.holdersPct * 100, pool, sentPct * 100); // what launch.ts puts on chain
    assert.equal(serverBps, sentPct * 100, `pool ${pool}`);
    const t = P.tradeSplit({ tierBps: tier, taxBps: tax, holdersPct: q.holdersPct, buybackPct: sentPct, v2: true, onchainPlatformBps: plat });
    const s = W.splitBps(tier, q.holdersPct * 100, serverBps);
    assert.deepEqual([t.holders, t.buyback], [(tier * 30) / 100, pool < 100 ? 0 : (tier * 30) / 100]);
    assert.ok(Math.abs(s.holders - t.holders) < 1 && Math.abs(s.buyback - t.buyback) < 1, "BuybackSplitPreview floors to whole bps only");
  }
});

test("audit fixes mirrored off chain: H-3 impact = contract safe_impact_sqrt_bps, M-1 preset within the hard caps", () => {
  // the same cases as cairo tests/test_buyback_unit.cairo band_and_impact_guards
  assert.equal(W.safeImpactSqrtBps(100, 0, 70, 3000), 3);
  assert.equal(W.safeImpactSqrtBps(300, 100, 100, 3000), 11); // audit 2026-12-07 D-2
  assert.equal(W.safeImpactSqrtBps(600, 300, 0, 10000), 49);
  assert.equal(W.safeImpactSqrtBps(100, 0, 99, 10000), 0);
  assert.ok(W.EARLY_PRESET.capBps <= W.EARLY_HARD_CAPS.capBps && W.EARLY_PRESET.walletBps <= W.EARLY_HARD_CAPS.walletBps && W.EARLY_PRESET.secs <= W.EARLY_HARD_CAPS.secs);
  assert.deepEqual(W.EARLY_HARD_CAPS, { secs: 600, capBps: 100, walletBps: 50 });
});

test("permit server mirrors the locker's launch checks (H-1 wiring, H-2 hops, M-1 caps) and the route is capped", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../lib/server/starknet/earlyBuy.ts", import.meta.url), "utf8");
  assert.match(src, /snCall\(token, "wiring"\)/);
  assert.match(src, /sameAddress\(wiring\[0\], EKUBO\.core\)/);
  assert.match(src, /snCall\(token, "pass_through"\)/);
  assert.match(src, /EARLY_HARD_CAPS\.walletBps/);
  assert.match(src, /position_of_token/);
  const route = fs.readFileSync(new URL("../app/api/starknet/early-permit/route.ts", import.meta.url), "utf8");
  assert.match(route, /readJsonCapped\(req, 4096\)/);
  assert.match(route, /rateLimit\(`sn:early-permit:\$\{callerIp\(req\)\}`/);
});

// ── snap12 audit L2 / L4 ──
test("keeperBuybackDue: $100+ kept AND the interval passed; never dust, never too soon", () => {
  const b = { pending: String(150n * 10n ** 18n), nextAt: 1_000 }; // 150 STRK kept
  assert.equal(W.keeperBuybackDue(b, 1, 18, 1_000, 100), true); // $150
  assert.equal(W.keeperBuybackDue(b, 0.5, 18, 1_000, 100), false); // $75
  assert.equal(W.keeperBuybackDue(b, 1, 18, 999, 100), false); // inside the 15 min
  assert.equal(W.keeperBuybackDue({ pending: "0", nextAt: 0 }, 1, 18, 5, 100), false);
  assert.equal(W.keeperBuybackDue(b, 0, 18, 1_000, 100), false); // unpriced: never
  assert.equal(W.keeperBuybackDue(null, 1, 18, 1_000, 100), false);
});
test("buybackOutcome: only a real buy (last_at or total_spent moved) is 'bought'", async () => {
  const before = { lastAt: 100, totalSpent: "5" };
  assert.equal(W.buybackOutcome(before, { lastAt: 200, totalSpent: "9" }), "bought");
  assert.equal(W.buybackOutcome(before, { lastAt: 100, totalSpent: "5" }), "nothing"); // out of band: BuybackArmed
  assert.equal(W.buybackOutcome(before, null), "unknown");
  const { readFileSync } = await import("node:fs");
  const ui = readFileSync(new URL("../components/starknet/BuybackRun.tsx", import.meta.url), "utf8");
  assert.match(ui, /out === "bought" \? \{ kind: "ok", text: "Buyback done: bought and burned" \}/);
  assert.match(ui, /Nothing to buy back this time/);
});
test("keeper: v7 sends no collect of its own (the $100 rows do); buyback only when keeperBuybackDue", async () => {
  const { readFileSync } = await import("node:fs");
  const k = readFileSync(new URL("../lib/server/starknet/keeper.ts", import.meta.url), "utf8");
  const fn = k.slice(k.indexOf("async function v7Calls"), k.indexOf("type Acct ="));
  assert.doesNotMatch(fn, /"collect"/);
  assert.match(fn, /keeperBuybackDue\(r\.buyback, px, r\.quote\.decimals, now, POOL_MIN_USD\)/);
});
