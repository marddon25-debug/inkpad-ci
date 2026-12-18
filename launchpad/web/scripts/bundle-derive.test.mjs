import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  return next(spec, ctx);
}`));

const { bundleSeedFromSignature, deriveBundleKey, deriveBundleWallets, deriveBundleKeyFor, deriveBundleWalletsFor, BUNDLE_DERIVE_MESSAGE } = await import("../lib/bundleDerive.ts");

const TOKEN_A = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";
const TOKEN_B = "0xe0f742b41353476f6da17cb32a27b9fbb6dfa18b";

test("per-launch: each token gets its OWN wallet set (no reuse across launches)", () => {
  const seed = bundleSeedFromSignature(SIG_A);
  const a = deriveBundleWalletsFor(seed, TOKEN_A, 20).map((w) => w.address);
  const b = deriveBundleWalletsFor(seed, TOKEN_B, 20).map((w) => w.address);
  assert.ok(a.every((x) => !b.includes(x)), "no wallet shared between two launches");
});

test("per-launch: different users never share wallets for the same token", () => {
  const a = deriveBundleWalletsFor(bundleSeedFromSignature(SIG_A), TOKEN_A, 20).map((w) => w.address);
  const b = deriveBundleWalletsFor(bundleSeedFromSignature(SIG_B), TOKEN_A, 20).map((w) => w.address);
  assert.ok(a.every((x) => !b.includes(x)), "no wallet shared between two users");
});

test("per-launch: never collides with the legacy token-less set; case-insensitive token; stable", () => {
  const seed = bundleSeedFromSignature(SIG_A);
  const legacy = deriveBundleWallets(seed, 100).map((w) => w.address);
  const v2 = deriveBundleWalletsFor(seed, TOKEN_A, 100).map((w) => w.address);
  assert.ok(v2.every((x) => !legacy.includes(x)), "domain-separated from the legacy derivation");
  assert.equal(deriveBundleKeyFor(seed, TOKEN_A.toLowerCase(), 3), deriveBundleKeyFor(seed, TOKEN_A, 3));
  assert.deepEqual(deriveBundleWalletsFor(seed, TOKEN_A, 5), deriveBundleWalletsFor(seed, TOKEN_A, 5));
});

const SIG_A = "0x" + "ab".repeat(65);
const SIG_B = "0x" + "cd".repeat(65);

test("same signature always re-derives the exact same wallets (the whole point)", () => {
  const seed = bundleSeedFromSignature(SIG_A);
  const a = deriveBundleWallets(seed, 5);
  const b = deriveBundleWallets(seed, 5);
  assert.deepEqual(a, b, "a user's wallets come back identical from their signature");
  // pinned so a refactor can never silently shift everyone's wallets
  assert.equal(a[0].address, "0x0905d164a19c39fFeE7f62237F8982aE0031081c");
});

test("wallets are distinct and index-stable", () => {
  const seed = bundleSeedFromSignature(SIG_A);
  const ws = deriveBundleWallets(seed, 10);
  assert.equal(new Set(ws.map((w) => w.address)).size, 10, "10 distinct addresses");
  assert.equal(ws[3].address, deriveBundleWallets(seed, 4)[3].address, "wallet #3 is the same whether you derive 4 or 10");
});

test("a different signature yields entirely different wallets", () => {
  const a = deriveBundleWallets(bundleSeedFromSignature(SIG_A), 3);
  const b = deriveBundleWallets(bundleSeedFromSignature(SIG_B), 3);
  assert.ok(a.every((w, i) => w.address !== b[i].address), "no overlap");
});

test("a derived key is a valid 32-byte private key", () => {
  const key = deriveBundleKey(bundleSeedFromSignature(SIG_A), 0);
  assert.match(key, /^0x[0-9a-f]{64}$/);
});

test("bad inputs are rejected", () => {
  assert.throws(() => bundleSeedFromSignature("0x1234"), /bad signature/);
  assert.throws(() => deriveBundleKey(bundleSeedFromSignature(SIG_A), -1), /bad index/);
});

test("the sign message is fixed (changing it would move everyone's wallets)", () => {
  assert.match(BUNDLE_DERIVE_MESSAGE, /^UniPad bundle wallets/);
  assert.match(BUNDLE_DERIVE_MESSAGE, /never share it/);
});
