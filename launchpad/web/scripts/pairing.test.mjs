#!/usr/bin/env node
// MARKET CAPS IN DOLLARS AND THE PAIRING PICKER'S DEPTH LABELS (lib/pairing.ts).
//
// The create pages take the opening cap in USD and convert it to the pad's per-asset units at
// the pairing asset's live price; these tests pin that arithmetic against lib/capUnits (same
// units, same bounds), the Deep / Medium / Thin thresholds, the constant-product ± 2% depth, and
// the grouping of stocks and memes. Offline: no node, wallet or network.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const p = await import("../lib/pairing.ts");
const units = await import("../lib/capUnits.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.join(here, "..", f), "utf8");

const USDC = { symbol: "USDC", decimals: 6 };
const WETH = { symbol: "WETH", decimals: 18 };

test("USD converts to raw pairing units exactly, rounding down", () => {
  assert.equal(p.usdToRaw("5000", 1, 6), 5_000_000_000n);
  assert.equal(p.usdToRaw("2458.15", 2458.15, 18), 10n ** 18n);
  assert.equal(p.usdToRaw("1", 3, 6), 333_333n, "one dollar of a $3 token, down to the raw unit");
  assert.equal(p.usdToRaw("abc", 1, 6), null);
  assert.equal(p.usdToRaw("10", 0, 6), null, "no price, no conversion - never a 0 price");
});

test("a USD cap lands on the same unit count readCap would give for the same amount", () => {
  const unit = 500_000_000_000_000n; // Robinhood WETH: 0.0005 WETH per unit
  const px = 2500; // $2,500 per WETH -> $1.25 per unit
  const r = p.readUsdCap("5000", WETH, unit, px);
  assert.ok(r.ok);
  assert.equal(r.units, 4000n, "$5,000 / $1.25");
  assert.equal(r.raw, 2n * 10n ** 18n, "2 WETH");
  const q = units.readCap("2", WETH, unit);
  assert.ok(q.ok && q.units === r.units && q.raw === r.raw);
});

test("bounds are the pad's bounds, said in dollars", () => {
  const r = p.readUsdCap("50", USDC, 10n ** 6n, 1);
  assert.equal(r.ok, false);
  assert.match(r.error, /Minimum is about \$100 \(\$100\)/);
  assert.equal(p.readUsdCap("20000000", USDC, 10n ** 6n, 1).ok, false, "above 10M units");
  assert.equal(p.readUsdCap("", USDC, 10n ** 6n, 1).ok, false);
});

test("depth tiers: Deep >= $1M, Thin < $50k, unmeasured is never thin", () => {
  assert.equal(p.depthTier(1_000_000), "deep");
  assert.equal(p.depthTier(999_999), "medium");
  assert.equal(p.depthTier(50_000), "medium");
  assert.equal(p.depthTier(49_999), "thin");
  assert.equal(p.depthTier(null), "unknown");
  assert.equal(p.depthTier(undefined), "unknown");
});

test("constant-product ± 2% depth is about 1% of a side, in the worse direction", () => {
  const d = p.cpDepth2Usd(10_000_000, 10_000_000);
  assert.ok(d > 99_000 && d < 100_000, `got ${d}`);
  assert.ok(p.cpDepth2Usd(1_000_000, 10_000_000) < 11_000, "the thin side decides");
  assert.equal(p.cpDepth2Usd(0, 10), null);
});

test("groups: stables, stocks on the stock chains, memes by name", () => {
  assert.equal(p.pairingGroupOf("base-mainnet", "USDC"), "stable");
  assert.equal(p.pairingGroupOf("arc-mainnet", "EURC"), "stable");
  assert.equal(p.pairingGroupOf("robinhood", "NVDA"), "stock");
  assert.equal(p.pairingGroupOf("robinhood", "WETH"), "major");
  assert.equal(p.pairingGroupOf("robinhood", "USDG"), "stable");
  assert.equal(p.pairingGroupOf("arc-mainnet", "AAPL"), "stock");
  assert.equal(p.pairingGroupOf("base-mainnet", "AAPL"), "major", "a ticker is only a stock where it was established");
  assert.equal(p.pairingGroupOf("base-mainnet", "BRETT"), "meme");
  assert.equal(p.pairingGroupOf("starknet", "STRK"), "major");
});

test("Arc launch pairs (owner 2026-11-01): our Uni stocks are the stocks group, third-party stock-named tokens are not offered", () => {
  assert.equal(p.pairingGroupOf("arc-mainnet", "UniTSLA"), "stock");
  assert.equal(p.pairingGroupOf("arc-mainnet", "UniSPY"), "stock");
  for (const s of ["TSLA", "NVDA", "AAPL", "OPENAI", "SPCX"]) assert.equal(p.launchPairOffered("arc-mainnet", s), false, s);
  assert.equal(p.launchPairOffered("arc-mainnet", "UniTSLA"), true);
  assert.equal(p.launchPairOffered("arc-mainnet", "USDC"), true);
  assert.equal(p.launchPairOffered("robinhood", "NVDA"), true, "other chains unchanged");
});

test("the create page types the cap in dollars and re-reads the price before signing", () => {
  const page = read("app/(site)/create/page.tsx");
  assert.match(page, /readUsdCap\(openMcapUsd, capQuote, capUnit, capPrice\.usd!\)/);
  const submit = page.slice(page.indexOf("async function submit()"));
  const reread = submit.indexOf("await capPrice.refresh()");
  const busy = submit.indexOf("setBusy(true)");
  assert.ok(reread > 0 && reread < busy, "the price is re-read before anything is sent");
  assert.match(page, /USD price unavailable for \{q\.symbol\}/, "no live price is said, not converted at 0");
  assert.match(page, /<PairingPicker/);
  assert.match(page, /options=\{quotes\.map/, "only what the venue accepts is selectable");
});

test("in-range liquidity depth: ~1% of L at price 1, capped by what the pool holds", () => {
  const base = { sqrtPriceX96: 2n ** 96n, liquidity: 10n ** 24n, dec0: 18, dec1: 18, px0: 1, px1: 1, mineIsToken0: true, reserve0Usd: 1e9, reserve1Usd: 1e9 };
  const d = p.clDepth2Usd(base);
  assert.ok(d > 9_900 && d < 10_000, `got ${d}`);
  assert.equal(p.clDepth2Usd({ ...base, mineIsToken0: false }).toFixed(6), d.toFixed(6), "symmetric at price 1");
  assert.equal(p.clDepth2Usd({ ...base, reserve1Usd: 500 }), 500, "a tight range runs out before 2%");
  assert.equal(p.clDepth2Usd({ ...base, liquidity: 0n }), null);
});
