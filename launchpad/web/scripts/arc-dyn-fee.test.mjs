import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import fs from "node:fs";

// lib/*.ts uses extensionless relative imports (Next/tsc style): resolve them to .ts here.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  return next(spec, ctx);
}`));
delete process.env.NEXT_PUBLIC_ARC_DYN_FEE;
const m = await import("../lib/arcDynFee.ts");

test("the dyn fee launcher is OFF unless NEXT_PUBLIC_ARC_DYN_FEE=1", () => {
  assert.equal(m.ARC_DYN_FEE_ON, false);
  assert.equal(m.ARC_MAX_FEE_BPS_SIDE, 1000);
});

test("arcDirectionalFeesError mirrors the launcher's per-side cap (platform + creator <= 10%)", () => {
  const ok = { creatorBuyBps: 300, creatorSellBps: 500 };
  assert.equal(m.arcDirectionalFeesError(ok, 100, 100), null); // 400 / 600 both <= 1000
  // creator alone over 10%
  assert.match(m.arcDirectionalFeesError({ creatorBuyBps: 1001, creatorSellBps: 0 }, 0, 0), /Buy creator tax/);
  assert.match(m.arcDirectionalFeesError({ creatorBuyBps: 0, creatorSellBps: 2000 }, 0, 0), /Sell creator tax/);
  // platform + creator over 10% on one side
  assert.match(m.arcDirectionalFeesError({ creatorBuyBps: 600, creatorSellBps: 0 }, 500, 0), /Buy platform fee \+ creator tax/);
  assert.match(m.arcDirectionalFeesError({ creatorBuyBps: 0, creatorSellBps: 600 }, 0, 500), /Sell platform fee \+ creator tax/);
  // non-integer bps rejected
  assert.match(m.arcDirectionalFeesError({ creatorBuyBps: 12.5, creatorSellBps: 0 }, 0, 0), /whole number/);
});

test("arcDynLaunchParams builds the ArcV4LauncherDyn.LaunchParams tuple (directional tax + split)", () => {
  const W = "0x00000000000000000000000000000000000a11ce";
  const p = m.arcDynLaunchParams(
    { name: "Foo", symbol: "FOO", metadataURI: "ipfs://x", openMarketCapUsdc: 5_000_000000n },
    { creatorBuyBps: 300, creatorSellBps: 500 },
    { holdersPct: 50, creatorPct: 30, marketingPct: 20, marketing: W },
  );
  assert.deepEqual(Object.keys(p), ["name", "symbol", "metadataURI", "creatorBuyBps", "creatorSellBps", "openMarketCapUsdc", "holdersBps", "creatorBps", "marketingBps", "marketing"]);
  assert.equal(p.creatorBuyBps, 300);
  assert.equal(p.creatorSellBps, 500);
  assert.equal(p.openMarketCapUsdc, 5_000_000000n);
  assert.equal(p.holdersBps, 5000);
  assert.equal(p.creatorBps, 3000);
  assert.equal(p.marketingBps, 2000);
  assert.equal(p.marketing.toLowerCase(), W);
});

test("the tuple field order matches the generated ABI's launch(p) components exactly", async () => {
  const src = fs.readFileSync(new URL("../lib/generated/arcV4LauncherDyn.abi.ts", import.meta.url), "utf8");
  const json = src.replace(/^\/\/.*$/gm, "").replace(/export const \w+ = /, "").replace(/ as const;?\s*$/, "");
  const abi = JSON.parse(json);
  const launch = abi.find((x) => x.type === "function" && x.name === "launch");
  const names = launch.inputs[0].components.map((c) => c.name);
  const built = Object.keys(m.arcDynLaunchParams(
    { name: "A", symbol: "A", metadataURI: "", openMarketCapUsdc: 1n },
    { creatorBuyBps: 0, creatorSellBps: 0 },
    { holdersPct: 0, creatorPct: 100, marketingPct: 0, marketing: "" },
  ));
  assert.deepEqual(built, names);
});

test("flag-off paths are untouched: every new dyn UI/route branch is gated behind ARC_DYN_FEE_ON", () => {
  const page = fs.readFileSync(new URL("../app/(site)/create/page.tsx", import.meta.url), "utf8");
  // the dyn flag is the only switch, and it requires arcV4 + V3LP
  assert.match(page, /const arcDyn = ARC_DYN_FEE_ON && arcV4 && mode === "V3LP";/);
  // the launch routes through the dyn client, added as a NEW earlier arm (the split arm is intact)
  assert.equal((page.match(/launchArcV4DynClient\(/g) ?? []).length, 1);
  assert.match(page, /: arcDyn\n[^]*?\? await launchArcV4DynClient\(chain, \{/);
  // the existing tax-split arm is preserved exactly (its own test also checks this)
  assert.equal((page.match(/launchArcV4SplitClient\(/g) ?? []).length, 1);
  assert.match(page, /\? arcSplit\n\s+\? await launchArcV4SplitClient/);
  // the symmetric slider is hidden under the flag, the post-launch disperse skipped under it
  assert.match(page, /\{!arcDyn && \(\n\s+<div className="mt-4">/);
  assert.match(page, /if \(!arcDyn && arcV4 && mode === "V3LP" && arcBundle\?\.sum\)/);
  // token page: the live fee split (buy/sell, read from the hook) shows for every Arc launch in the
  // public "Where fees go" panel (2026-10-30), which reads the same resolver
  const tokenPage = fs.readFileSync(new URL("../app/(site)/token/[address]/TokenPageClient.tsx", import.meta.url), "utf8");
  assert.match(tokenPage, /\{arcLaunched && <ArcFeeFlow token=\{token\.address\}( pool=\{token\.pool\} quote=\{token\.quote\} quoteSymbol=\{token\.quoteSymbol\})? \/>\}/);
  // dashboard: the owner setters card is gated
  const dash = fs.readFileSync(new URL("../components/owner/PlatformFeeControls.tsx", import.meta.url), "utf8");
  assert.match(dash, /\{ARC_DYN_FEE_ON && <ArcDynFeeControls \/>\}/);
});

test("onchainFeeControls: flag OFF leaves the Arc controls read-only (no setter)", { skip: process.env.NEXT_PUBLIC_ARC_DYN_FEE === "1" ? "suite launched with the flag ON" : false }, async () => {
  // NEXT_PUBLIC_ARC_DYN_FEE is unset in this process, so the module evaluated with the flag off.
  const off = await import("../lib/onchainFeeControls.ts");
  const creation = off.ONCHAIN_FEE_CONTROLS.find((c) => c.id === "arc-creation-fee");
  const plat = off.ONCHAIN_FEE_CONTROLS.find((c) => c.id === "arc-token-platform-fee");
  assert.equal(creation.setter, undefined);
  assert.equal(plat.setter, undefined);
  assert.match(creation.note, /Read-only for now/);
});

test("onchainFeeControls: the flag ON wires the launcher setters (source)", () => {
  const src = fs.readFileSync(new URL("../lib/onchainFeeControls.ts", import.meta.url), "utf8");
  assert.match(src, /const ARC_DYN_FEE_ON = process\.env\.NEXT_PUBLIC_ARC_DYN_FEE === "1";/);
  assert.match(src, /ARC_DYN_FEE_ON \? \{ setter: \{ contract: "arcV4LauncherDyn", fn: "setCreationFeeUsdc"/);
  assert.match(src, /ARC_DYN_FEE_ON \? \{ setter: \{ contract: "arcV4LauncherDyn", fn: "setDefaultPlatformFee"[^]*?shape: "buy-sell"/);
});
