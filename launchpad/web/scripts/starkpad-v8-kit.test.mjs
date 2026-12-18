// STARKPad launcher v8 deploy kit (cairo/scripts/v8-kit-lib.mjs, deploy-v8.mjs), offline: the owner's settings inside
// the class bounds (read from cairo/starkpad_v8/src), the setup calls in the layout the SITE decodes (launcherV8/abi.ts),
// the default tiers equal to the constructor's and the site's, the constructor's owner slot, the artifact guard, the
// verdict, the bundle leg cap vs Starknet's per-transaction L2 gas limit. The on-chain proof is CI job v8kit.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const L = await import("../cairo/scripts/v8-kit-lib.mjs");
const A = await import("../lib/starknet/launcherV8/abi.ts");
const MW = await import("../lib/starknet/maxWallet.ts");
const FS = await import("../lib/starknet/feeSchedule.ts");
const locker = fs.readFileSync(new URL("../cairo/starkpad_v8/src/locker_v8.cairo", import.meta.url), "utf8");
const konst = (name) => { const m = locker.match(new RegExp(`const ${name}: \\w+ = ([0-9_]+);`)); assert.ok(m, name); return Number(m[1].replace(/_/g, "")); };

test("the owner's config is inside every hard bound of check_config", () => {
  const c = L.KIT_CONFIG;
  assert.ok(c.creator_share_cap_bps <= konst("MAX_SHARE_BPS") && c.creator_share_bps <= c.creator_share_cap_bps);
  assert.ok(c.snipe_platform_bps <= 10000 && c.snipe_creator_bps <= 10000 && c.snipe_dest <= 1);
  assert.ok(c.buy_tax_cap_bps <= konst("MAX_BUY_TAX_BPS") && c.total_cost_cap_bps <= konst("MAX_TOTAL_COST_BPS"));
  assert.ok(c.reserve_cap_bps <= konst("MAX_RESERVE_BPS") && c.opening_cap_bps <= konst("MAX_OPENING_BPS"));
  assert.ok(c.creator_delay >= konst("MIN_CREATOR_DELAY") && c.creator_delay <= konst("MAX_DELAY"));
  assert.ok(c.platform_delay >= konst("MIN_PLATFORM_DELAY") && c.platform_delay <= konst("MAX_DELAY"));
  assert.deepEqual([c.creator_share_bps, c.creator_share_cap_bps, c.snipe_platform_bps, c.snipe_creator_bps, c.buy_tax_cap_bps, c.reserve_cap_bps, c.platform_delay], [1000, 2000, 5000, 5000, 0, 2000, 172800]);
});

test("setup calls: set_config in the layout the site decodes, STRK allowed, the default tiers", () => {
  const [cfg, quote, tiers] = L.setupCalls("0x123");
  assert.deepEqual([cfg.entrypoint, quote.entrypoint, tiers.entrypoint], ["set_config", "set_quote", "set_default_tiers"]);
  const site = A.decodeConfig(cfg.calldata);
  assert.deepEqual(site, { creatorShareBps: 1000, creatorShareCapBps: 2000, snipePlatformBps: 5000, snipeCreatorBps: 5000, snipeDest: 0, buyTaxCapBps: 0, totalCostCapBps: 1000, reserveCapBps: 2000, openingCapBps: 1000, creatorDelay: 172800, platformDelay: 172800 });
  assert.deepEqual(L.decodeConfig(cfg.calldata), L.KIT_CONFIG);
  assert.equal(BigInt(quote.calldata[0]), BigInt(L.STRK));
  assert.equal(quote.calldata[1], "0x1");
  assert.deepEqual(A.decodeDefaultTiers(tiers.calldata), [{ mcapUsd: 0, maxWalletBps: 200, maxTxBps: 0 }, { mcapUsd: 10000, maxWalletBps: 150, maxTxBps: 0 }, { mcapUsd: 50000, maxWalletBps: 10000, maxTxBps: 0 }]);
});

test("default tiers = the constructor's rows = the site's DEFAULT_TIERS_USD", () => {
  const rows = [...locker.matchAll(/DefaultTier \{ mcap_usd: (\d+), max_wallet_bps: (\d+), max_tx_bps: (\d+) \}/g)].map((m) => ({ mcap_usd: +m[1], max_wallet_bps: +m[2], max_tx_bps: +m[3] }));
  assert.deepEqual(rows, L.KIT_TIERS);
  assert.deepEqual(MW.DEFAULT_TIERS_USD.map((r) => ({ mcap_usd: r.fromUsd, max_wallet_bps: Math.round(r.pct * 100), max_tx_bps: 0 })), L.KIT_TIERS);
});

test("constructor: 11 felts, owner = platform recipient = the owner wallet, fee range = the site's fee schedule", () => {
  const c = L.lockerCtor({ tokenClass: "0x1234" });
  assert.equal(c.length, 11);
  assert.equal(BigInt(c[0]), BigInt(L.OWNER));
  assert.equal(BigInt(c[1]), BigInt(L.OWNER));
  assert.deepEqual([Number(BigInt(c[2])), Number(BigInt(c[3]))], [FS.FEES_V2.onchainPlatform.minBps, FS.FEES_V2.onchainPlatform.maxBps]);
  assert.equal(BigInt(c[9]), 0x1234n);
  assert.throws(() => L.lockerCtor({ tokenClass: "0x0" }));
  assert.throws(() => L.lockerCtor({ tokenClass: "0x1", feeMaxBps: 601 }));
  const u = L.udcDeployCall("0x99", c);
  assert.equal(u.calldata[2], "0x0", "unique = 0: the address does not depend on the deployer");
});

test("artifact guard refuses missing pins, old builds, other Sierra, other hashes and files", () => {
  const pins = { classes: { token: { classHash: "0x11", compiledClassHash: "0x22", sierraSha256: "aa", casmSha256: "bb" } } };
  const good = { classHash: "0x11", compiledClassHash: "0x22", sierraVersion: "1.10.0", sierraSha256: "aa", casmSha256: "bb" };
  assert.equal(L.classGuard("token", good, pins).ok, true);
  assert.equal(L.classGuard("locker", good, pins).ok, false);
  assert.match(L.classGuard("token", { ...good, sierraVersion: "1.7.0" }, pins).why, /1\.10\.0/);
  assert.match(L.classGuard("token", { ...good, compiledClassHash: "0x23" }, pins).why, /compiled/);
  assert.match(L.classGuard("token", { ...good, casmSha256: "cc" }, pins).why, /sha256/);
  assert.match(L.classGuard("token", { ...good, classHash: L.V8_NEVER_DECLARE[2] }, { classes: { token: { ...pins.classes.token, classHash: L.V8_NEVER_DECLARE[2] } } }).why, /NEVER_DECLARE/);
  assert.equal(L.auditGate({ audit: null }).ok, false);
});

test("verdict: only all-PASS passes", () => {
  assert.equal(L.verdict([{ r: "PASS" }]).code, 0);
  assert.equal(L.verdict([{ r: "PASS" }, { r: "UNREAD" }]).code, 1);
  assert.equal(L.verdict([{ r: "FAIL" }]).code, 1);
  assert.equal(L.verdict([]).code, 1);
});

test("bundle leg cap: worst-case launch stays under half of Starknet's 1.11e9 L2 gas per transaction", () => {
  const perLeg = 9_800_000, base = 88_000_000, airdrop50 = 138_000_000;
  assert.ok(base + airdrop50 + L.BUNDLE_LEG_CAP * perLeg < L.MAX_L2_GAS_PER_TX / 2);
  assert.ok(base + airdrop50 + 100 * perLeg > L.MAX_L2_GAS_PER_TX, "100 legs + a full airdrop would not fit: why the class constant must come down");
});
