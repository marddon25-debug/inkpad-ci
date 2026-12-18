import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

// Resolve extensionless relative imports (Next/tsc style) to .ts.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  return next(spec, ctx);
}`));

const m = await import("../lib/arcWalletBundle.ts");
const U = (n) => BigInt(Math.round(n * 1e6)); // USDC 6-dp

test("bundle fee is a flat 3% whatever the wallet count (owner 2026-11-02)", () => {
  assert.equal(m.bundleFeeBps(0), 0);
  for (const n of [1, 10, 11, 60, 100, 200, 300]) assert.equal(m.bundleFeeBps(n), 300);
  assert.equal(m.BUNDLE_FEE_MAX_BPS, 2000);
});

test("bundleFeeOf applies the tranche rate, floored, never negative", () => {
  assert.equal(m.bundleFeeOf(U(100), 10), U(3)); // 3% of 100 = 3
  assert.equal(m.bundleFeeOf(U(100), 11), U(3)); // flat 3%
  assert.equal(m.bundleFeeOf(0n, 10), 0n);
  assert.equal(m.bundleFeeOf(-5n, 10), 0n);
});

test("funding adds gas headroom per wallet; zero buys fund nothing", () => {
  assert.equal(m.fundingPerWallet(U(1)), U(1) + m.GAS_BUFFER_USDC);
  assert.equal(m.fundingPerWallet(0n), 0n);
  assert.equal(m.bundleFundingTotal([U(1), U(2), 0n]), U(3) + 2n * m.GAS_BUFFER_USDC);
  assert.equal(m.bundleBuyTotal([U(1), U(2), 0n]), U(3));
});

test("bundleOpenCost = every wallet's funding + fee on the bought total", () => {
  const buys = [U(10), U(10)]; // 2 wallets, 20 USDC bought
  const { funding, fee, total } = m.bundleOpenCost(buys);
  assert.equal(funding, U(20) + 2n * m.GAS_BUFFER_USDC);
  assert.equal(fee, U(0.6)); // 3% of 20
  assert.equal(total, funding + fee);
});

test("bundleBuyError catches empty, over-cap, bad key, and insufficient balance", () => {
  const good = { address: "0x" + "a".repeat(40), secret: "0x" + "1".repeat(64), buyUsdc: U(10) };
  assert.match(m.bundleBuyError([], 10n ** 18n), /at least one/i);
  assert.match(m.bundleBuyError([{ ...good, secret: "0xbad" }], 10n ** 18n), /key/i);
  const many = Array.from({ length: m.BUNDLE_MAX_WALLETS + 1 }, () => good); // 301 since the cap went to 300
  assert.match(m.bundleBuyError(many, 10n ** 30n), /Up to/i);
  assert.match(m.bundleBuyError([good], 0n), /Not enough/i);
  assert.equal(m.bundleBuyError([good], 10n ** 18n), null);
});

test("fee wallet is the owner wallet ending 4444", () => {
  assert.match(m.BUNDLE_FEE_WALLET, /4444$/);
});
