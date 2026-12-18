#!/usr/bin/env node
// STARKPad v7 per-launch fee split: the shared client-safe module (lib/starknet/feeSplit.ts) mirrors the Cairo
// locker's check_split / split (cairo/starkpad/tests/split_v7_unit.cairo uses the same cases), and the server wiring
// (calldata, Launched / Collected decoding, fee readers) carries it. Pure parts only (no RPC, no wallet).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/starknet/feeSplit.ts");
const { v7SplitOf } = await import("../lib/starknet/v2.ts");
const { starknetSplit } = await import("../lib/fees.ts");

const W = "0x3a7";
const sp = (h, b, m, c, w = m ? W : "0x0") => ({ holdersBps: h, buybackBps: b, marketingBps: m, creatorBps: c, marketingWallet: w });
const ok = (s, o) => S.validateSplit(s, o).ok;
const errs = (s, o) => S.validateSplit(s, o).errors.join(" | ");

test("caps: creator + marketing <= 70%, holders + buyback >= 30%; module is client-safe", () => {
  assert.deepEqual(S.SPLIT_CAPS, { totalBps: 10000, maxCreatorPlusMarketingBps: 7000, minHoldersPlusBuybackBps: 3000 });
  const src = readFileSync(new URL("../lib/starknet/feeSplit.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /^import /m); // no imports at all: safe for any client bundle
  // the contract's constants are the same numbers
  const cairo = readFileSync(new URL("../cairo/starkpad/src/buyback_locker.cairo", import.meta.url), "utf8");
  assert.match(cairo, /SPLIT_MAX_CREATOR_MARKETING_BPS: u32 = 7000;/);
  assert.match(cairo, /SPLIT_MIN_HOLDERS_BUYBACK_BPS: u32 = 3000;/);
});

test("presets: Balanced 30/30/0/40, Community 50/30/0/20, Burn 20/60/0/20, Growth 25/25/20/30; all valid", () => {
  const m = Object.fromEntries(S.PRESETS.map((p) => [p.id, Object.values(p.split)]));
  assert.deepEqual(m, { balanced: [3000, 3000, 0, 4000], community: [5000, 3000, 0, 2000], burn: [2000, 6000, 0, 2000], growth: [2500, 2500, 2000, 3000] });
  for (const p of S.PRESETS) assert.ok(ok({ ...p.split, marketingWallet: p.split.marketingBps ? W : "" }), p.id);
  assert.match(errs({ ...S.PRESETS[3].split, marketingWallet: "" }), /needs a marketing wallet/); // Growth without a wallet
  assert.deepEqual(S.DEFAULT_FEE_SPLIT, sp(3000, 3000, 0, 4000));
});

test("every bucket at 0 (cairo check_every_bucket_at_zero)", () => {
  for (const s of [sp(0, 3000, 2000, 5000), sp(3000, 0, 2000, 5000), sp(3000, 3000, 0, 4000), sp(3000, 3000, 4000, 0), sp(10000, 0, 0, 0), sp(0, 10000, 0, 0)]) assert.ok(ok(s), JSON.stringify(s));
  assert.match(errs(sp(0, 0, 0, 0)), /sum to 10000/);
});

test("cap edges (cairo check_cap_edges)", () => {
  assert.ok(ok(sp(1500, 1500, 0, 7000)));
  assert.ok(ok(sp(1500, 1500, 7000, 0)));
  assert.ok(ok(sp(1500, 1500, 3500, 3500)));
  assert.match(errs(sp(1500, 1499, 0, 7001)), /at most 70%/);
  assert.match(errs(sp(1499, 1500, 7001, 0)), /at least 30%/);
  assert.match(errs(sp(3000, 3000, 0, 3999)), /got 9999/);
  assert.match(errs(sp(3000, 3000, 0, 4001)), /got 10001/);
  for (const bad of [-1, 1.5, 10001, NaN, "3000", null]) assert.ok(!ok({ ...sp(3000, 3000, 0, 4000), holdersBps: bad }), String(bad));
  assert.match(errs(null), /missing/);
});

test("marketing wallet rules + forbidden addresses; wallet normalized", () => {
  assert.match(errs(sp(2500, 2500, 2000, 3000, "")), /needs a marketing wallet/);
  assert.match(errs(sp(2500, 2500, 2000, 3000, "0x0")), /needs a marketing wallet/);
  assert.match(errs(sp(3000, 3000, 0, 4000, W)), /must be empty/);
  assert.match(errs(sp(2500, 2500, 2000, 3000, "nope")), /not a valid Starknet address/);
  assert.match(errs(sp(2500, 2500, 2000, 3000, "0x" + "f".repeat(64))), /not a valid/); // >= P
  const forbidden = ["0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b", "0xdead"];
  assert.match(errs(sp(2500, 2500, 2000, 3000, "0x5dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b"), { forbiddenWallets: forbidden }), /cannot be the token/);
  assert.match(errs(sp(2500, 2500, 2000, 3000, "0xDEAD"), { forbiddenWallets: forbidden }), /cannot be the token/);
  const r = S.validateSplit(sp(2500, 2500, 2000, 3000, "0x0003A7"));
  assert.equal(r.ok && r.split.marketingWallet, "0x3a7");
  assert.equal(S.validateSplit(sp(3000, 3000, 0, 4000, "")).split.marketingWallet, "0x0");
});

test("pool rule (contract MIN_BUYBACK_POOL_FEE + safe_impact > 0): buyback needs a 1%+ pool and a share that can move the price", () => {
  assert.match(errs(sp(3000, 3000, 0, 4000), { pool: { poolFeeBps: 99, taxBps: 0 } }), /at least 1%/);
  assert.ok(ok(sp(3000, 3000, 0, 4000), { pool: { poolFeeBps: 100, taxBps: 0 } }));
  assert.ok(ok(sp(3000, 0, 0, 7000), { pool: { poolFeeBps: 30, taxBps: 0 } })); // no buyback: any pool
  // base 30 bps (1% pool, 0.7% tax): 30 x b x 3 / 8 / 10000 >= 1 needs b >= 889
  assert.match(errs(sp(2112, 888, 0, 7000), { pool: { poolFeeBps: 100, taxBps: 70 } }), /too small/);
  assert.ok(ok(sp(2111, 889, 0, 7000), { pool: { poolFeeBps: 100, taxBps: 70 } }));
});

test("rounding: dust to buyback, or to holders with no buyback (cairo split_rounding_dust_goes_to_buyback)", () => {
  const a = S.splitAmount(1_000_003n, sp(3333, 3333, 1111, 2223));
  assert.deepEqual(a, { holders: 333_300n, marketing: 111_100n, creator: 222_300n, buyback: 333_303n });
  const b = S.splitAmount(1_000_003n, sp(3333, 0, 3333, 3334));
  assert.deepEqual(b, { holders: 333_302n, marketing: 333_300n, creator: 333_401n, buyback: 0n });
  for (const s of S.PRESETS) { const x = S.splitAmount(999_999_999n, s.split); assert.equal(x.holders + x.buyback + x.marketing + x.creator, 999_999_999n); }
});

test("calldata: v7SplitOf needs a split whose holders match holders_bps", () => {
  const o = { protectSecs: 0, maxWalletBps: 100, maxTxBps: 50, holdersBps: 2500, split: sp(2500, 2500, 2000, 3000) };
  assert.deepEqual(v7SplitOf(o), { buybackBps: 2500, marketingBps: 2000, creatorBps: 3000, marketingWallet: W });
  assert.throws(() => v7SplitOf({ ...o, split: undefined }), /needs its fee split/);
  assert.throws(() => v7SplitOf({ ...o, holdersBps: 3000 }), /mismatch/);
});

test("fees reader: v7 creator / marketing / buyback from get_split, not 'the rest'", () => {
  const X = 1n << 128n;
  const pool = (bps) => (BigInt(bps) * X) / 10_000n;
  const o = { side: "quote", poolFeeX128: pool(200), taxBps: 0, platformBps: 100, holdersBps: 2500, feeLocker: true, v7: { buybackBps: 2500, marketingBps: 2000, creatorBps: 3000 } };
  const r = starknetSplit(2_000_000n, o);
  // half the 2% pool fee is platform (floored on the 0.128 fee: 999_999), base 1_000_001 split 25/25/20/30, dust to buyback
  assert.equal(r.platform, 999_999n);
  assert.deepEqual([r.holders, r.buyback, r.marketing, r.creator], [250_000n, 250_001n, 200_000n, 300_000n]);
  assert.equal(r.platform + r.holders + r.buyback + r.marketing + r.creator, 2_000_000n);
  const t = starknetSplit(2_000_000n, { ...o, side: "token" });
  assert.deepEqual([t.holders, t.marketing, t.creator, t.buyback], [500_001n, 200_000n, 300_000n, 0n]); // holders' + buyback's + dust burned
  // older lockers unchanged: the creator is the rest
  const v6 = starknetSplit(2_000_000n, { ...o, v7: undefined });
  assert.deepEqual([v6.holders, v6.creator, v6.marketing], [250_000n, 750_001n, undefined]);
});

test("server wiring: launch validates with the shared module, decodes the v7 Launched layout, readers call get_split", () => {
  const launch = readFileSync(new URL("../lib/server/starknet/launch.ts", import.meta.url), "utf8");
  assert.match(launch, /import \{ validateSplit, type FeeSplit \} from "\.\.\/\.\.\/starknet\/feeSplit";/);
  assert.match(launch, /validateSplit\(want, \{ pool, forbiddenWallets: \[\.\.\.forbidden, \.\.\.SPLIT_FORBIDDEN\] \}\)/);
  assert.match(launch, /const SPLIT_FORBIDDEN = \[EKUBO\.core, EKUBO\.positions, EKUBO\.router, V2\.avnuExchange, V2\.vault, "0xdead"\];/);
  assert.match(launch, /sameAddress\(split\.marketingWallet, token\)/);
  assert.match(launch, /if \(!useV7 && splitAsked\) throw bad/);
  assert.match(launch, /ev\.data\[isV7Locker\(lockAt\) \? 16 : 12\]/); // liquidity after the 4 split fields
  const launches = readFileSync(new URL("../lib/server/starknet/launches.ts", import.meta.url), "utf8");
  assert.match(launches, /const o7 = isV7Locker\(locker\) \? 4 : 0;/);
  assert.match(launches, /marketingWallet: snAddress\(flEv\.data\[12\]\)/);
  const rewards = readFileSync(new URL("../lib/server/starknet/rewards.ts", import.meta.url), "utf8");
  assert.match(rewards, /snCall\(locker, "get_split", \[id\]\)/);
  const fees = readFileSync(new URL("../lib/server/fees.ts", import.meta.url), "utf8");
  assert.match(fees, /sp\.creatorBps !== undefined/);
});
