import assert from "node:assert/strict";
import { test } from "node:test";
import { register, registerHooks } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });

// Offline config/API checks. No dotenv, provider, wallet or deployment script is loaded.
process.env.NEXT_PUBLIC_CHAINS = "arc-mainnet";
const chains = await import("../lib/chains.ts");
const { GET: venues } = await import("../app/api/venues/route.ts");
const { ARC_RELEASE } = await import("../lib/arcRelease.ts");
const { ARC_V3_RELEASE } = await import("../lib/arcV3Release.ts");
const { selectedArcV3ExecutionPolicy } = await import("../lib/arcV3ExecutionPolicy.ts");

test("a configured active launchpad is absent from pending and upcoming announcements", () => {
  const active = new Set(chains.venueChainCatalog().filter(chains.isDeployed).map(c => c.key));
  assert.ok(active.has("arc-mainnet"), "the generic Arc deployment already exists in this configuration");
  for (const announcement of [...chains.UPCOMING_MAINNETS, ...chains.ANNOUNCED]) {
    assert.equal(active.has(announcement.key), false, `${announcement.key} is simultaneously active and pending`);
  }
  assert.ok(chains.ANNOUNCED.some(c => c.key === "ethereum-mainnet"), "genuinely undeployed targets remain announced");
});

test("the real venues response gives each chain one active-or-scheduled identity", async () => {
  const response = await venues();
  assert.equal(response.status, 200);
  const body = await response.json();
  const keys = body.chains.map(c => c.key);
  for (const upcoming of body.upcomingMainnets) {
    assert.equal(keys.includes(upcoming.key), false, `${upcoming.key} appears in both API catalogs`);
    assert.equal(upcoming.writeEnabled, false);
  }
  const arc = body.chains.find(c => c.key === "arc-mainnet");
  assert.equal(arc.chainId, 5042);
  assert.equal(arc.launchpad, "live");
  assert.equal(arc.v2.state, "deployable");
  assert.equal(arc.v4.state, "audit-blocked");
  assert.match(body.semantics.live, /configured.*production compatibility/);
});

test("catalog correction cannot release V4 or the separate Arc V3 prototype", () => {
  const arc = chains.CHAINS.find(c => c.key === "arc-mainnet");
  assert.equal(chains.DEFAULT_CHAIN, "arc-mainnet");
  assert.equal(chains.hasV3(arc), true);
  assert.equal(chains.hasCurve(arc), false);
  assert.equal(chains.bundlerFor(arc), "");
  // Off while Arc's first HoodLaunchpad (paused for a referral payout bug) is configured.
  const retiredDlmm = ["0x29760384023991e77eb4ad4c7439def2b590c5b7"].includes((arc.contracts.dlmmLaunchpad ?? "").toLowerCase());
  assert.equal(chains.hasDlmm(arc), !retiredDlmm);
  assert.equal(chains.V4_MAINNET_RELEASED, false);
  assert.equal(chains.hasV4(arc), false);
  assert.equal(chains.v4LauncherFor(arc), "");
  assert.equal(ARC_RELEASE.release.writeEnabled, false);
  assert.equal(ARC_RELEASE.release.externalAuditApproved, false);
  assert.equal(ARC_RELEASE.release.mainnetReleaseApproved, false);
  assert.equal(ARC_V3_RELEASE.release.writeEnabled, false);
  assert.equal(ARC_V3_RELEASE.release.mainnetReleased, false);
  assert.equal(ARC_V3_RELEASE.release.auditApproved, false);
  assert.equal(selectedArcV3ExecutionPolicy(), null);
});
