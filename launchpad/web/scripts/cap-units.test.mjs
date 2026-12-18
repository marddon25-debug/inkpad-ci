#!/usr/bin/env node
// THE OPENING CAP, WRITTEN IN THE PAIRING ASSET, AND EVERYTHING THAT HAS TO AGREE WITH IT.
//
// Launchpad v3 bounds an opening cap as a count of units (100 / 5,000 / 10,000,000) and prices
// the pool at `count * unit`. With the unit fixed at one whole token, the floor was $268,800 in
// WETH and $2.58 in MON (2026-09-25). The pad now takes a unit per asset; lib/capUnits.ts turns a
// typed amount into that count; lib/generated/capUnits.json is the table the deploy writes on
// chain. These tests pin the arithmetic, the table, and the paths that must use them.
//
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
process.env.NEXT_PUBLIC_CHAINS = "arc-mainnet,robinhood,bsc-mainnet,monad-mainnet";
const units = await import("../lib/capUnits.ts");
const { CHAINS, quotesFor } = await import("../lib/chains.ts");
const { deriveCurve } = await import("../lib/client/dlmmCurve.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "..");
const read = (p) => readFileSync(path.join(web, p), "utf8");
const table = JSON.parse(read("lib/generated/capUnits.json"));

const USDC = { symbol: "USDC", decimals: 6 };
const WETH = { symbol: "WETH", decimals: 18 };

test("a stable keeps whole units: the original $100 / $5,000 / $10M", () => {
  const u = 10n ** 6n;
  const r = units.readCap("5000", USDC, u);
  assert.ok(r.ok);
  assert.equal(r.units, 5000n);
  assert.equal(r.raw, 5_000_000_000n);
  assert.equal(units.readCap("99.99", USDC, u).ok, false, "below 100 units is refused");
  assert.match(units.readCap("99", USDC, u).error, /Minimum is \$100\b/);
  assert.equal(units.readCap("10000001", USDC, u).ok, false, "above 10M units is refused");
});

test("WETH at a 0.0005 unit: 2.5 WETH is 5,000 units, and the floor is 0.05 WETH, not 100 WETH", () => {
  const u = 5n * 10n ** 14n;
  const r = units.readCap("2.5", WETH, u);
  assert.ok(r.ok);
  assert.equal(r.units, 5000n);
  assert.equal(r.raw, 25n * 10n ** 17n);
  assert.equal(r.rounded, false);
  assert.equal(units.readCap("0.0499", WETH, u).ok, false);
  assert.ok(units.readCap("0.05", WETH, u).ok);
  assert.equal(units.defaultCapInput(WETH, u), "2.5", "the default is 5,000 units of the asset");
});

test("an amount between two units rounds DOWN and says so", () => {
  const u = 5n * 10n ** 14n;
  const r = units.readCap("2.50049", WETH, u);
  assert.ok(r.ok);
  assert.equal(r.units, 5000n, "the pool can only open at a whole number of units");
  assert.equal(r.raw, 25n * 10n ** 17n, "raw is the cap the pool will REALLY open at");
  assert.equal(r.rounded, true);
});

test("the reader refuses what it cannot represent instead of guessing", () => {
  assert.equal(units.readCap("", USDC, 10n ** 6n).ok, false);
  assert.equal(units.readCap(".", USDC, 10n ** 6n).ok, false);
  assert.equal(units.readCap("1e5", USDC, 10n ** 6n).ok, false);
  assert.match(units.readCap("100.0000001", USDC, 10n ** 6n).error, /6 decimals/);
  assert.ok(units.readCap("$5,000", USDC, 10n ** 6n).ok, "a pasted $ and thousands separator are fine");
});

test("formatting: dollars for stables, the asset for everything else, never float-rounded", () => {
  assert.equal(units.formatCap(5_000_000_000n, USDC), "$5,000");
  assert.equal(units.formatCap(25n * 10n ** 17n, WETH), "2.5 WETH");
  assert.equal(units.formatCapChip(1_000_000_000n, USDC), "$1k");
  assert.equal(units.formatCapChip(5n * 10n ** 17n, WETH), "0.5");
  assert.equal(units.formatQuoteAmount(123456789012345678901234567n, 18), "123,456,789.01234567");
});

test("the deploy's table covers every pairing asset on every chain getting pad v3", () => {
  for (const key of ["robinhood", "bsc-mainnet", "monad-mainnet"]) {
    const c = CHAINS.find((x) => x.key === key);
    assert.ok(c, `${key} missing from CHAINS`);
    const rows = table.chains[key];
    assert.ok(rows, `${key} missing from capUnits.json`);
    for (const q of quotesFor(c)) {
      const row = rows[q.address.toLowerCase()];
      assert.ok(row, `${key} ${q.symbol} has no unit - setQuotes would leave it on whole units`);
      assert.equal(row.decimals, q.decimals, `${key} ${q.symbol} decimals drifted from the chain config`);
    }
  }
});

test("every unit is below the pad's ceiling, and worth between $0.50 and $5 at generation", () => {
  const ceiling = 10n ** 27n / 10_000_000n; // TOTAL_SUPPLY / MAX_OPEN_MCAP, Launchpad._setQuoteUnit
  for (const [key, rows] of Object.entries(table.chains)) {
    for (const [addr, row] of Object.entries(rows)) {
      const u = row.unit === "0" ? 10n ** BigInt(row.decimals) : BigInt(row.unit);
      assert.ok(u <= ceiling, `${key} ${row.symbol} unit ${u} is above the pad's ceiling and setQuotes would revert`);
      const usd = (Number(u) / 10 ** row.decimals) * row.priceUsd;
      assert.ok(usd >= 0.5 && usd <= 5, `${key} ${row.symbol} (${addr}) unit is worth $${usd.toFixed(2)}`);
    }
  }
});

test("capUnitFor reads the table, and falls back to one whole token", () => {
  const rh = CHAINS.find((x) => x.key === "robinhood");
  const weth = quotesFor(rh).find((q) => q.symbol === "WETH");
  assert.equal(units.capUnitFor("robinhood", weth), BigInt(table.chains.robinhood[weth.address.toLowerCase()].unit));
  assert.equal(units.capUnitFor("arc-mainnet", { address: "0x3600000000000000000000000000000000000000", decimals: 6 }), 10n ** 6n);
});

test("the DLMM curve built from a raw cap is the curve built from the same whole-unit cap", () => {
  const a = deriveCurve({ openMcapUnits: 5000n, supplyUnits: 1_000_000_000n, quoteDecimals: 6, baseDecimals: 18, graduateAtMultiple: 10n });
  const b = deriveCurve({ openMcapUnits: 0n, openMcapQuoteRaw: 5_000_000_000n, supplyUnits: 1_000_000_000n, quoteDecimals: 6, baseDecimals: 18, graduateAtMultiple: 10n });
  assert.deepEqual(b, a);
  // and a cap no whole-unit input could express: 2.5 WETH
  const c = deriveCurve({ openMcapUnits: 0n, openMcapQuoteRaw: 25n * 10n ** 17n, supplyUnits: 1_000_000_000n, quoteDecimals: 18, baseDecimals: 18, graduateAtMultiple: 10n });
  assert.ok(c.sqrtStartPrice > 0n && c.migrationQuoteThreshold > 0n);
});

// ── the paths that must use all of the above ──────────────────────────────────────────────

test("the DLMM launch binds createLaunch to the id in its OWN receipt, not the simulation's", () => {
  const src = read("lib/client/dlmmLaunch.ts");
  assert.doesNotMatch(src, /const configId = sim1\.result/, "the simulated id can belong to someone else's template");
  assert.match(src, /eventName !== "ConfigCreated"/);
  assert.match(src, /a\.partner\?\.toLowerCase\(\) === owner\.toLowerCase\(\)/, "the event must be ours: partner == this wallet");
});

test("the DLMM launch asks the factory whether the quote can graduate BEFORE the config is signed", () => {
  const src = read("lib/client/dlmmLaunch.ts");
  const check = src.indexOf("dlmmQuoteIsWhitelisted(chainKey, quote)");
  const write = src.indexOf('functionName: "createConfig"');
  assert.ok(check > 0 && write > 0 && check < write, "the whitelist check must run before createConfig");
  assert.match(src, /catch \{\s*throw new Error\(`Could not confirm/, "an unreadable answer stops the launch");
});

test("the atomic v3 launch checks the pairing asset and reads the pad's unit at signing time", () => {
  const src = read("lib/client/exec.ts");
  const fn = src.slice(src.indexOf("export async function launchAndBuyV3Client"), src.indexOf("const bundleInputs"));
  assert.match(fn, /launchWriteGuard\(cfg, owner, "v3", quoteConfig,/, "quoteAllowed must be checked on this path");
  assert.doesNotMatch(fn, /launchWriteGuard\(cfg, owner, "v3", undefined,/);
  assert.match(fn, /functionName: "mcapUnitOf"/, "the unit comes from the pad");
  assert.match(fn, /if \(!isRevert\(e\)\) throw/, "an RPC failure must not silently become whole units");
  assert.match(fn, /await ensureQuote\(cfg\.chainId, owner, quote,/, "the opening buy is funded in the PAIRING asset");
});

test("the create page parses the opening buy in the pairing asset's decimals, not the base's", () => {
  const page = read("app/(site)/create/page.tsx");
  assert.match(page, /parseUnits\(t, capQuote\.decimals\)/);
  assert.doesNotMatch(page, /parseUnits\(t, cfg\.baseDecimals \?\? 18\)/);
  assert.match(page, /Your opening buy · \{capQuote(Shown)?\.symbol\}/);
});

test("the DLMM venue offers only the factory's quote assets, and waits for them", () => {
  const page = read("app/(site)/create/page.tsx");
  assert.match(page, /if \(mode === "DLMM"\) \{\s*if \(elig && "allowed" in elig\) return listedQuotes\.filter/);
  assert.match(page, /return listedQuotes\.slice\(0, 1\);/, "until the factory answers, only the base is offered");
  assert.match(page, /mode === "DLMM" && !\(elig && "allowed" in elig\)/, "and the launch is blocked until it has answered");
});

test("the Assets tab no longer refuses routes into Arc", () => {
  const src = read("components/AssetBridge.tsx");
  assert.doesNotMatch(src, /LI\.FI doesn't route to Arc/);
  assert.doesNotMatch(src, /toId === ARC_CHAIN_ID/);
});

test("the fixed-price curve is off where it prices a launch at pocket change, and only there", async () => {
  const { hasCurve, curveUnavailableReason, curveTooCheap, hasV3 } = await import("../lib/chains.ts");
  const by = (k) => CHAINS.find((c) => c.key === k);
  const mon = by("monad-mainnet"), rh = by("robinhood"), bsc = by("bsc-mainnet");
  assert.ok(hasV3(mon), "precondition: Monad has a pad");
  assert.equal(curveTooCheap(mon), true, "2 WMON of FDV is cents");
  assert.equal(hasCurve(mon), false);
  assert.match(curveUnavailableReason(mon), /opens at 2 WMON of fully diluted value/);
  assert.match(curveUnavailableReason(mon), /\$0\.\d\d/);
  assert.equal(curveTooCheap(rh), false, "2 ETH is thousands of dollars");
  assert.equal(curveTooCheap(bsc), false, "2 BNB is over a thousand dollars");
  assert.equal(hasCurve(rh), true);
  assert.equal(hasCurve(bsc), true);
});

test("the create page does not default to a venue that is off", () => {
  const page = read("app/(site)/create/page.tsx");
  assert.match(page, /curveGraduatesToV2\(cfg\) && hasCurve\(cfg\) \? "CURVE" : "V3LP"/);
});
