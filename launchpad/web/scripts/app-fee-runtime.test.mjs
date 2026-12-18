// The app fee is owner-set at runtime: the durable store (lib/server/platformSettings.ts), else
// APP_FEE_BPS on the server, read per request (default 30, hard cap 1000 = 10% since 2026-10-22,
// invalid -> default), served at /api/fee-model?app=1, fetched once per session by the browser
// with a 30 bps fallback, and written into lib/appFee.ts's live binding that every trading path
// reads. Offline.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));

delete process.env.APP_FEE_BPS;
const fee = await import("../lib/appFee.ts");
const live = await import("../lib/client/appFeeLive.ts");
const ROOT = new URL("../", import.meta.url);

const withEnv = (v, fn) => {
  const prev = process.env.APP_FEE_BPS;
  if (v === undefined) delete process.env.APP_FEE_BPS; else process.env.APP_FEE_BPS = v;
  try { return fn(); } finally { if (prev === undefined) delete process.env.APP_FEE_BPS; else process.env.APP_FEE_BPS = prev; }
};

test("defaults: 30 bps, cap 1000 (10%)", () => {
  assert.equal(fee.APP_FEE_DEFAULT_BPS, 30);
  assert.equal(fee.APP_FEE_MAX_BPS, 1000);
  assert.equal(fee.APP_SWAP_FEE_BPS, 30, "no env: the live rate starts at the default");
});

test("the cap: anything above 1000 bps is clamped to 1000; values up to 10% pass", () => {
  assert.equal(fee.parseAppFeeBps("1000"), 1000);
  assert.equal(fee.parseAppFeeBps("1001"), 1000);
  assert.equal(fee.parseAppFeeBps("5000"), 1000);
  assert.equal(fee.parseAppFeeBps(250), 250, "a mid-range value is taken as set, not capped at the old 100");
  assert.equal(withEnv("999", () => fee.appFeeBpsFromEnv()), 999);
  assert.equal(withEnv("20000", () => fee.appFeeBpsFromEnv()), 1000);
});

test("invalid input falls back to the default; valid values (0 included) are taken as set", () => {
  for (const bad of [undefined, null, "", "  ", "abc", "-5", "30.5", "1e2", "0x1e", -1, 12.5, NaN, Infinity, {}, true]) {
    assert.equal(fee.parseAppFeeBps(bad), 30, `bad: ${String(bad)}`);
  }
  assert.equal(fee.parseAppFeeBps("0"), 0, "the owner may turn the fee off");
  assert.equal(fee.parseAppFeeBps(" 45 "), 45);
  assert.equal(withEnv(undefined, () => fee.appFeeBpsFromEnv()), 30);
  assert.equal(withEnv("garbage", () => fee.appFeeBpsFromEnv()), 30);
  assert.equal(withEnv("50", () => fee.appFeeBpsFromEnv()), 50, "read at call time, not at import");
});

test("browser fallback: a failed or malformed fetch keeps 30 bps", async () => {
  assert.equal(live.appFeeFromResponse(null), 30);
  assert.equal(live.appFeeFromResponse({ appFeeBps: "nope" }), 30);
  assert.equal(live.appFeeFromResponse({ appFeeBps: 400 }), 400, "mid-range app fees pass under the 10% cap");
  assert.equal(live.appFeeFromResponse({ appFeeBps: 4000 }), 1000, "still clamped to 1000");
  assert.equal(live.appFeeFromResponse({ appFeeBps: 40 }), 40);
  let calls = 0;
  const failing = async () => { calls++; throw new Error("offline"); };
  assert.equal(await live.loadAppFeeBps(failing), 30);
  assert.equal(await live.loadAppFeeBps(failing), 30);
  assert.equal(calls, 1, "fetched once per session");
  assert.equal(fee.getAppFeeBps(), 30);
});

test("the live binding: one update reaches every importer and every default argument", () => {
  try {
    assert.equal(fee.setAppFeeBps(50), 50);
    assert.equal(fee.APP_SWAP_FEE_BPS, 50);
    assert.equal(fee.APP_SWAP_FEE_LABEL, "0.5%");
    assert.equal(fee.appFeeOf(10_000n), 50n);
    assert.equal(fee.splitAppFee(10_000n).net, 9_950n);
    assert.equal(fee.setAppFeeBps("9999"), 1000, "the setter caps too");
    assert.equal(fee.setAppFeeBps("bad"), 30, "an invalid update is the default, never a guess");
  } finally {
    fee.setAppFeeBps(30);
  }
  assert.equal(fee.APP_SWAP_FEE_BPS, 30);
});

test("served from /api/fee-model?app=1 with a short cache; Starknet planner reads the env per call", () => {
  const route = fs.readFileSync(new URL("app/api/fee-model/route.ts", ROOT), "utf8");
  assert.match(route, /searchParams\.get\("app"\) === "1"/);
  // The live value now comes from the durable store (applied to the live bindings), not straight
  // from the env - the env is the fallback inside loadPlatformSettings.
  assert.match(route, /applyPlatformSettings\(\)/);
  assert.match(route, /appFeeBps: s\.appSwapFeeBps/);
  assert.match(route, /bundleFeeBps: s\.bundleFeeBps/);
  assert.match(route, /cdnHeaders\(30, 60\)/);
  const sn = fs.readFileSync(new URL("lib/server/starknet/fees.ts", ROOT), "utf8");
  // Starknet swaps have their own 1% rate since 2026-12-08 (STARKPAD_SWAP_FEE_BPS, read per call), not the app fee
  assert.match(sn, /Math\.min\(starknetSwapBps\(\), cfgBps\)/);
  assert.match(sn, /process\.env\.STARKPAD_SWAP_FEE_BPS/);
  const providers = fs.readFileSync(new URL("components/Providers.tsx", ROOT), "utf8");
  assert.match(providers, /loadAppFeeBps\(\)/);
});
