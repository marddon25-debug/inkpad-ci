// Fees waiting (/dev/fees, /api/fees, the token page's "Fees waiting" row): the arithmetic in
// lib/fees.ts, checked against the chain and against the contracts it mirrors.
//
//  - v3OwedFees: replays raw pool reads captured on Arc mainnet at one block and must equal, to the
//    unit, what an eth_call of TimelockLocker.collectFees(token) returned at that same block.
//  - evmLockerSplit: TimelockLocker._split, including the platform's share of the creator's cut.
//  - starknetSplit: cairo/starkpad locker.cairo (v4) and fee_locker.cairo collect(), re-derived here.
//  - the "untested is not clean" rule: an unread figure stays null and prints "Unread", never $0.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  v3OwedFees, subWrap, evmLockerSplit, starknetSplit, curveLpSplit, sumUsd, rawUsd, chainTotals, fmtFeeUsd, fmtRaw, lpStateText,
} from "../lib/fees.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Captured 2026-10-17 on Arc mainnet (chain 5042), block 26406926: positions(), slot0().tick,
// feeGrowthGlobal{0,1}X128 and ticks(lower/upper).feeGrowthOutside{0,1}X128 of the locked launch
// position, and the result of eth_call collectFees(token) on its locker at the SAME block.
const ARC = [
  {
    name: "PAD (pad v3, locker 0x5A36…bC41)",
    tickLower: -887220, tickUpper: 414480,
    position: ["1000302013468478961", "280740041675115656002747919", "46550601001522456199976340002571884457017666", "0", "0"],
    tick: 414152,
    fg0: "715114728425963052513704110", fg1: "509469628399757815919885609912465695614052888",
    lower: ["0", "0"], upper: ["0", "0"],
    collectFees: ["1276897", "1360807612129112610480706"],
  },
  {
    name: "CANARY3 (pad v1, locker 0x0Cd3…24e1)",
    tickLower: -887220, tickUpper: 483540,
    position: ["31665567295468961", "0", "0", "0", "0"],
    tick: 481977,
    fg0: "163609860137026844401277860", fg1: "26835218586268879704589794191297832806456381614",
    lower: ["0", "0"], upper: ["0", "0"],
    collectFees: ["15224", "2497197923363301834122235"],
  },
];

test("v3OwedFees equals an eth_call of collectFees on Arc mainnet, to the unit", () => {
  for (const f of ARC) {
    const [liq, in0, in1, o0, o1] = f.position.map(BigInt);
    const got = v3OwedFees(
      { liquidity: liq, feeGrowthInside0LastX128: in0, feeGrowthInside1LastX128: in1, tokensOwed0: o0, tokensOwed1: o1 },
      { tick: f.tick, feeGrowthGlobal0X128: BigInt(f.fg0), feeGrowthGlobal1X128: BigInt(f.fg1), lowerOutside0: BigInt(f.lower[0]), lowerOutside1: BigInt(f.lower[1]), upperOutside0: BigInt(f.upper[0]), upperOutside1: BigInt(f.upper[1]) },
      f.tickLower, f.tickUpper,
    );
    assert.equal(String(got.owed0), f.collectFees[0], `${f.name} token0`);
    assert.equal(String(got.owed1), f.collectFees[1], `${f.name} token1`);
  }
});

test("v3OwedFees: out of range and wrapped growth follow the v3 core", () => {
  const Q = 1n << 128n;
  const pos = { liquidity: Q, feeGrowthInside0LastX128: 0n, feeGrowthInside1LastX128: 0n, tokensOwed0: 7n, tokensOwed1: 0n };
  // price above the range: inside = upperOutside - lowerOutside (global cancels)
  const above = v3OwedFees(pos, { tick: 500, feeGrowthGlobal0X128: 1000n, feeGrowthGlobal1X128: 0n, lowerOutside0: 100n, lowerOutside1: 0n, upperOutside0: 400n, upperOutside1: 0n }, 0, 100);
  assert.equal(above.owed0, 7n + 300n);
  // price below the range: inside = lowerOutside - upperOutside
  const below = v3OwedFees(pos, { tick: -50, feeGrowthGlobal0X128: 1000n, feeGrowthGlobal1X128: 0n, lowerOutside0: 900n, lowerOutside1: 0n, upperOutside0: 600n, upperOutside1: 0n }, 0, 100);
  assert.equal(below.owed0, 7n + 300n);
  // the last-poke snapshot may sit "above" the current inside value modulo 2^256
  assert.equal(subWrap(5n, 10n), (1n << 256n) - 5n);
  const wrapped = v3OwedFees({ ...pos, feeGrowthInside0LastX128: (1n << 256n) - 10n, tokensOwed0: 0n }, { tick: 50, feeGrowthGlobal0X128: 20n, feeGrowthGlobal1X128: 0n, lowerOutside0: 0n, lowerOutside1: 0n, upperOutside0: 0n, upperOutside1: 0n }, 0, 100);
  assert.equal(wrapped.owed0, 30n);
});

test("evmLockerSplit is TimelockLocker._split", () => {
  // every live Arc locker: creatorFeeBps 5000, no platformShareBps (pays as 0)
  assert.deepEqual(evmLockerSplit(1276897n, 5000, 0), { creator: 638448n, platform: 638449n });
  // the coming platform share takes its cut of the creator's half
  const s = evmLockerSplit(10_000n, 5000, 2000);
  assert.deepEqual(s, { creator: 4000n, platform: 6000n });
  assert.deepEqual(evmLockerSplit(0n, 5000, 0), { creator: 0n, platform: 0n });
  for (const a of [1n, 3n, 999_999n, 10n ** 24n + 7n]) {
    const x = evmLockerSplit(a, 5000, 1234);
    assert.equal(x.creator + x.platform, a, "nothing lost or invented");
  }
});

// cairo/starkpad/src/locker.cairo collect(): quote and token sides, re-derived independently.
function v4Collect(qa, ta, fee, { tax, burn, bps, hbps }) {
  const Q128 = 1n << 128n;
  const taxQ = (BigInt(tax) * Q128) / 10000n;
  const qt = tax ? (qa * taxQ) / fee : 0n, tt = tax ? (ta * taxQ) / fee : 0n;
  const ttBurn = (tt * BigInt(burn)) / 10000n;
  const q = qa - qt, qPlat = (q * BigInt(bps)) / 10000n, qHold = ((q - qPlat) * BigInt(hbps)) / 10000n, qCreator = q - qPlat - qHold;
  const t = ta - tt, tPlat = (t * BigInt(bps)) / 10000n, tBurn = ((t - tPlat) * BigInt(hbps)) / 10000n, tCreator = t - tPlat - tBurn;
  return { quote: { creator: qt + qCreator, platform: qPlat, holders: qHold }, token: { creator: tt - ttBurn + tCreator, platform: tPlat, holders: tBurn + ttBurn } };
}
// cairo/starkpad/src/fee_locker.cairo _collect() (no community).
function feeLockerCollect(qa, ta, fee, { tax, burn, plat, hbps }) {
  const q128 = (b) => (BigInt(b) << 128n) / 10000n;
  const qp = (qa * q128(plat)) / fee, tp = (ta * q128(plat)) / fee, qt = (qa * q128(tax)) / fee, tt = (ta * q128(tax)) / fee;
  const ttBurn = (tt * BigInt(burn)) / 10000n;
  const qb = qa - qp - qt, qh = (qb * BigInt(hbps)) / 10000n, qc = qb - qh;
  const tb = ta - tp - tt, tBurn = (tb * BigInt(hbps)) / 10000n, tc = tb - tBurn;
  return { quote: { creator: qt + qc, platform: qp, holders: qh }, token: { creator: tt - ttBurn + tc, platform: tp, holders: tBurn + ttBurn } };
}

test("starknetSplit matches the STARKPad lockers' collect, both sides", () => {
  // a 1% pool + 2% tax (the live STONKS launch's shape), platform 20%, holders 25%
  const fee = 10208471007628153903901238222953046343n; // 3% as X128, read from the launch record
  const o = { tax: 200, burn: 1000, bps: 2000, hbps: 2500 };
  for (const [qa, ta] of [[3131821395733119061n, 10n ** 24n], [1n, 1n], [0n, 5n], [987654321n, 123456789012345678n]]) {
    const want = v4Collect(qa, ta, fee, o);
    const common = { poolFeeX128: fee, taxBps: o.tax, burnBps: o.burn, platformBps: o.bps, holdersBps: o.hbps, feeLocker: false };
    assert.deepEqual(starknetSplit(qa, { ...common, side: "quote" }), want.quote, `v4 quote ${qa}`);
    assert.deepEqual(starknetSplit(ta, { ...common, side: "token" }), want.token, `v4 token ${ta}`);
  }
  // fee locker: 1% tier + 1% tax + 1% platform fee, holders 50%
  const fl = 3n * ((1n << 128n) / 100n);
  const p = { tax: 100, burn: 5000, plat: 100, hbps: 5000 };
  for (const [qa, ta] of [[10n ** 18n, 10n ** 24n], [3n, 7n]]) {
    const want = feeLockerCollect(qa, ta, fl, p);
    const common = { poolFeeX128: fl, taxBps: p.tax, burnBps: p.burn, platformBps: p.plat, holdersBps: p.hbps, feeLocker: true };
    assert.deepEqual(starknetSplit(qa, { ...common, side: "quote" }), want.quote, `fee locker quote ${qa}`);
    assert.deepEqual(starknetSplit(ta, { ...common, side: "token" }), want.token, `fee locker token ${ta}`);
  }
  // community mode moves the creator's parts to holders, and nothing is lost
  const c = starknetSplit(10n ** 18n, { side: "quote", poolFeeX128: fl, taxBps: 100, platformBps: 100, holdersBps: 5000, feeLocker: true, creatorCommunity: true, taxCommunity: true });
  assert.equal(c.creator, 0n);
  assert.equal(c.creator + c.platform + c.holders, 10n ** 18n);
});

test("curveLpSplit is the curve pad's _settle_lp (lpCreatorShareBps to the creator)", () => {
  assert.deepEqual(curveLpSplit(1000n, 8000), { creator: 800n, platform: 200n });
  assert.deepEqual(curveLpSplit(7n, 8000), { creator: 5n, platform: 2n });
});

test("an unread figure is null and prints Unread, never $0", () => {
  assert.equal(sumUsd([1, null, 2]), null);
  assert.equal(sumUsd([1, 2]), 3);
  assert.equal(rawUsd(10n ** 18n, 18, 0), null, "no price is not a price of zero");
  assert.equal(rawUsd(10n ** 18n, 18, null), null);
  assert.equal(rawUsd(0n, 18, null), 0, "a zero amount is worth zero at any price");
  assert.equal(rawUsd(1276897n, 6, 1), 1.276897);
  assert.equal(fmtFeeUsd(null), "Unread");
  assert.equal(fmtFeeUsd(0), "$0");
  assert.equal(fmtFeeUsd(0.004), "<$0.01");
  assert.equal(fmtRaw("1360807612129112610480706", 18), "1.36M");
  assert.equal(lpStateText("in-pool"), "In pool, not claimable");
  const row = (c, p, t, unread = []) => ({ creatorUsd: c, platformUsd: p, totalUsd: t, unread });
  const totals = chainTotals([row(1, 2, 3), row(null, 1, null, ["pool fee state"]), row(0, 0, 0)]);
  assert.equal(totals.unreadRows, 1);
  assert.equal(totals.totalUsd, 3, "unread rows are counted, not summed as zero");
});

test("the fees surfaces: plain copy, no em or en dashes, never the banned name", () => {
  const files = ["lib/fees.ts", "lib/server/fees.ts", "app/api/fees/route.ts", "app/(site)/dev/fees/page.tsx", "components/fees/FeesDashboard.tsx", "components/fees/FeesWaitingRow.tsx", "components/fees/FeeActions.tsx"];
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), "utf8");
    assert.ok(!/[–—]/.test(src), `${f} has an em or en dash`);
    assert.ok(!/launchy/i.test(src), `${f} names Launchy`);
  }
  // the pages only build transactions for the connected wallet: no private key, no server signer
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), "utf8");
    assert.ok(!/privateKeyToAccount|DEV_PRIVATE_KEY|walletClient|devAccount/.test(src), `${f} must not sign`);
  }
  // /dev/admin gets exactly one link to the fees page
  const admin = fs.readFileSync(path.join(root, "app/(site)/dev/admin/page.tsx"), "utf8");
  assert.equal((admin.match(/href="\/dev\/fees"/g) ?? []).length, 1);
});
