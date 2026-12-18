#!/usr/bin/env node
// New Arc mainnet launches go ONLY through ArcV4Launcher (lib/chains.ts arcLaunchGate).
//
// The live Arc pad v3 (0xc6f9…56C1) carries the unfixed pre-initialised-pool CRITICAL A-1: a
// 1 USDC back-run took 99.90% of a launch on a fork of real Arc state. Until
// NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET is configured the create page must refuse every Arc launch
// (pad v3, DLMM, anything), and once it is configured the v4 launcher is the only Arc venue.
// Other chains are untouched. Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));

process.env.NEXT_PUBLIC_CHAINS = "arc-mainnet,base-mainnet";
delete process.env.NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET;
const { CHAINS, arcLaunchGate, hasArcV4, isDeployed, ARC_LAUNCHES_PAUSED, ARC_V4_ONLY } = await import("../lib/chains.ts");

const arc = CHAINS.find((c) => c.key === "arc-mainnet");
const withV4 = (c) => ({ ...c, contracts: { ...c.contracts, arcV4Launcher: "0x1111111111111111111111111111111111111111" } });

test("Arc without the v4 launcher is paused, even though the old pad is still deployed", () => {
  assert.ok(arc, "arc-mainnet missing from CHAINS");
  assert.equal(isDeployed(arc), true, "the live pad v3 keeps Arc deployed (trading, reads)");
  assert.equal(hasArcV4(arc), false);
  assert.equal(arcLaunchGate(arc), "paused");
  assert.match(ARC_LAUNCHES_PAUSED, /^Arc launches are paused until the new launcher is live\./);
});

test("Arc with the v4 launcher configured launches through it only", () => {
  assert.equal(arcLaunchGate(withV4(arc)), "v4");
  assert.match(ARC_V4_ONLY, /Uniswap v4/);
});

test("other chains are not gated", () => {
  const base = CHAINS.find((c) => c.key === "base-mainnet");
  assert.ok(base, "base-mainnet missing from CHAINS");
  assert.equal(arcLaunchGate(base), null);
  assert.equal(arcLaunchGate(withV4(base)), null, "a stray arcV4Launcher on another chain gates nothing");
});

test("the create page refuses Arc launches in the button, the venue picker AND submit()", () => {
  const page = readFileSync(new URL("../app/(site)/create/page.tsx", import.meta.url), "utf8");
  // blockReason (disables the Launch button) names the pause and the v4-only rule.
  assert.match(page, /: arcGate === "paused"\s*\n\s*\? ARC_LAUNCHES_PAUSED\s*\n\s*: arcGate === "v4" && mode !== "V3LP"\s*\n\s*\? ARC_V4_ONLY/);
  // submit() refuses before any wallet or contract call.
  assert.match(page, /if \(arcGate === "paused" \|\| \(arcGate === "v4" && \(mode !== "V3LP" \|\| !arcV4\)\)\) \{/);
  // every venue but the v4 pool is switched off on Arc.
  assert.match(page, /arcGate === "paused" \|\| \(arcGate === "v4" && id !== "V3LP"\)/);
  // the v4 branch is dispatched before any pad v3 / DLMM path can be reached for V3LP.
  const v4At = page.indexOf("arcV4 && mode === \"V3LP\"\n              // ArcV4Launcher");
  const padAt = page.indexOf("await launchAndBuyV3Client(chain");
  assert.ok(v4At > 0 && padAt > v4At, "launchArcV4Client must be dispatched ahead of the pad v3 paths");
});
