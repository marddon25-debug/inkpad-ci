// THE PLATFORM OWNER'S WEB-CONTROLLED FEES (2026-10-22): a durable store (lib/server/platformSettings.ts)
// is the source of truth for the app swap fee and the Arc launch-bundle fee, editable at runtime
// from /dev/owner with no redeploy. This checks the pure core (clamp/merge/defaults/message), the
// owner-gate (only the platform-owner wallet's signature writes - everyone else is a 403), the
// live bindings, and that /api/fee-model + /api/platform-settings serve the live value. Offline.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

// Blank the KV env so the store falls back to defaults / the local fs (never production KV).
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.APP_FEE_BPS;

const { privateKeyToAccount } = await import("viem/accounts");
// A throwaway key, used ONLY to drive the signature path in this test.
const OWNER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ownerAcct = privateKeyToAccount(OWNER_KEY);
const OTHER_KEY = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
const otherAcct = privateKeyToAccount(OTHER_KEY);

// MUST be set before the module is first evaluated: PLATFORM_FEE_OWNER is read at import.
process.env.PLATFORM_FEE_OWNER = ownerAcct.address;

const P = await import("../lib/platformFees.ts");
const store = await import("../lib/server/platformSettings.ts");
const fee = await import("../lib/appFee.ts");
const bundle = await import("../lib/arcBundle.ts");
const ROOT = new URL("../", import.meta.url);

test("clampFeeBps: a whole number is capped to [0,1000]; garbage falls back to the default, never 0", () => {
  assert.equal(P.clampFeeBps(0, 30), 0, "the owner may turn a fee off");
  assert.equal(P.clampFeeBps(45, 30), 45);
  assert.equal(P.clampFeeBps(1000, 30), 1000);
  assert.equal(P.clampFeeBps(1001, 30), 1000, "capped at 10%");
  assert.equal(P.clampFeeBps(50000, 30), 1000);
  assert.equal(P.clampFeeBps("250", 30), 250, "a stored string is accepted");
  for (const bad of [undefined, null, "", "abc", -1, 12.5, NaN, Infinity, {}, true, "30.5"]) {
    assert.equal(P.clampFeeBps(bad, 30), 30, `bad -> default, not 0: ${String(bad)}`);
  }
});

test("isValidFeeBps: strict integer in [0,1000] for writes", () => {
  for (const ok of [0, 1, 30, 100, 999, 1000]) assert.equal(P.isValidFeeBps(ok), true, String(ok));
  for (const bad of [-1, 1001, 1500, 12.5, "30", NaN, Infinity, null, undefined]) assert.equal(P.isValidFeeBps(bad), false, String(bad));
});

test("defaults + merge: app fee from env (else 0.3%), bundle 3%; a partial/garbage blob keeps the defaults", () => {
  const d = P.platformFeeDefaults();
  assert.equal(d.appSwapFeeBps, 30);
  assert.equal(d.bundleFeeBps, 300);
  assert.deepEqual(P.mergePlatformSettings({ appSwapFeeBps: 45 }, d), { appSwapFeeBps: 45, bundleFeeBps: 300 });
  assert.deepEqual(P.mergePlatformSettings({ appSwapFeeBps: 99999, bundleFeeBps: 250 }, d), { appSwapFeeBps: 1000, bundleFeeBps: 250 });
  assert.deepEqual(P.mergePlatformSettings(null, d), d);
  assert.deepEqual(P.mergePlatformSettings({ appSwapFeeBps: "bad", bundleFeeBps: -4 }, d), d, "invalid -> default");
});

test("the signing message binds key, value and time - restated nowhere else", () => {
  assert.equal(P.settingMessage({ key: "appSwapFeeBps", bps: 45, at: 1700 }), "Pad platform fee update\nkey: appSwapFeeBps\nbps: 45\nat: 1700");
});

test("owner-gate: only the platform-owner wallet's signature verifies; everyone else is refused", async () => {
  assert.equal(P.isFeeOwner(ownerAcct.address), true);
  assert.equal(P.isFeeOwner(otherAcct.address), false);
  assert.equal(P.isFeeOwner("not-an-address"), false);

  const at = Date.now();
  const key = "appSwapFeeBps";
  const bps = 75;
  const ownerSig = await ownerAcct.signMessage({ message: P.settingMessage({ key, bps, at }) });
  const otherSig = await otherAcct.signMessage({ message: P.settingMessage({ key, bps, at }) });

  assert.equal(await P.verifyOwnerSetting({ key, bps, at, signature: ownerSig }), true, "the owner's signature passes");
  assert.equal(await P.verifyOwnerSetting({ key, bps, at, signature: otherSig }), false, "a non-owner is refused");
  assert.equal(await P.recoverSettingSigner(P.settingMessage({ key, bps, at }), ownerSig), P.PLATFORM_FEE_OWNER);

  // tampering with the value invalidates the signature (it was signed over bps:75)
  assert.equal(await P.verifyOwnerSetting({ key, bps: 76, at, signature: ownerSig }), false, "a changed value breaks the sig");
  // a stale timestamp is refused even with the owner's signature
  const staleAt = Date.now() - 20 * 60_000;
  const staleSig = await ownerAcct.signMessage({ message: P.settingMessage({ key, bps, at: staleAt }) });
  assert.equal(await P.verifyOwnerSetting({ key, bps, at: staleAt, signature: staleSig }), false, "outside the clock window");
  // malformed / out-of-range / unknown key all fail closed
  assert.equal(await P.verifyOwnerSetting({ key, bps, at, signature: "0xdeadbeef" }), false);
  assert.equal(await P.verifyOwnerSetting({ key: "nope", bps, at, signature: ownerSig }), false);
  assert.equal(await P.verifyOwnerSetting({ key, bps: 1001, at, signature: ownerSig }), false);
});

test("setPlatformSetting fails closed: a non-owner signature is a 403, an out-of-range value a 400 - before any write", async () => {
  const at = Date.now();
  const otherSig = await otherAcct.signMessage({ message: P.settingMessage({ key: "appSwapFeeBps", bps: 90, at }) });
  await assert.rejects(
    () => store.setPlatformSetting({ key: "appSwapFeeBps", bps: 90, at, signature: otherSig }),
    (e) => e.status === 403,
    "a non-owner signature is rejected 403",
  );
  await assert.rejects(
    () => store.setPlatformSetting({ key: "appSwapFeeBps", bps: 5000, at, signature: "0x" + "ab".repeat(65) }),
    (e) => e.status === 400,
    "an out-of-range value is a 400",
  );
  await assert.rejects(
    () => store.setPlatformSetting({ key: "mystery", bps: 50, at, signature: "0x" + "ab".repeat(65) }),
    (e) => e.status === 400,
    "an unknown key is a 400",
  );
});

test("the live bindings: applying the store writes the app fee and the Arc bundle fee that every path reads", async () => {
  const applied = await store.applyPlatformSettings();
  assert.equal(applied.appSwapFeeBps, 30, "no env / no stored value -> the default");
  assert.equal(applied.bundleFeeBps, 300);
  assert.equal(fee.APP_SWAP_FEE_BPS, 30, "the app-fee live binding is set");
  assert.equal(bundle.getArcBundleFeeBps(), 300, "the Arc bundle-fee live binding is set");

  // the bundle setter clamps to 0..1000 and ignores garbage (fail closed)
  assert.equal(bundle.setArcBundleFeeBps(250), 250);
  assert.equal(bundle.getArcBundleFeeBps(), 250);
  assert.equal(bundle.setArcBundleFeeBps("9999"), 1000, "capped at 10%");
  assert.equal(bundle.setArcBundleFeeBps("bad"), 1000, "garbage leaves the current rate");
  bundle.setArcBundleFeeBps(300); // back to the default
});

test("/api/fee-model?app=1 serves the live store value (app + bundle), cap 1000", () => {
  const route = fs.readFileSync(new URL("app/api/fee-model/route.ts", ROOT), "utf8");
  assert.match(route, /applyPlatformSettings\(\)/);
  assert.match(route, /appFeeBps: s\.appSwapFeeBps/);
  assert.match(route, /bundleFeeBps: s\.bundleFeeBps/);
  assert.match(route, /maxBps: APP_FEE_MAX_BPS/);
  assert.equal(fee.APP_FEE_MAX_BPS, 1000);
});

test("/api/platform-settings: GET serves the live values, POST is owner-signature-gated", () => {
  const route = fs.readFileSync(new URL("app/api/platform-settings/route.ts", ROOT), "utf8");
  assert.match(route, /export async function GET/);
  assert.match(route, /export async function POST/);
  assert.match(route, /setPlatformSetting\(/, "the write goes through the owner-gated store");
  assert.match(route, /applyPlatformSettings\(\)/, "the read re-applies the live bindings");
  assert.match(route, /rateLimit\(/, "the write is rate-limited");
});
