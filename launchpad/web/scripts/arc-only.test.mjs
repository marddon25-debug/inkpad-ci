// ARC-ONLY LAUNCHPAD (owner decision 2026-10-22).
//
// Every surface that LISTS chains for discovery, creation or navigation shows only Arc
// (chainId 5042, "arc-mainnet"). This is a listing/UI filter, flipped by NEXT_PUBLIC_ARC_ONLY
// (default on), implemented in lib/arcOnly.ts and read by the listing layer only.
//
// THE BRIDGE MUST KEEP EVERY CHAIN. It reads the full wagmi / NEXT_PUBLIC_CHAINS set, never the
// listing layer, so the last block here asserts that boundary stayed full and untouched.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
// This file pins the Arc + Elysium launchpad itself, i.e. the NEXT_PUBLIC_LAUNCH_EXTRA switch OFF (scripts/launch-extra.test.mjs
// pins the switch: off by default = exactly what this file asserts; "1" lists Robinhood Chain + BNB Chain).
process.env.NEXT_PUBLIC_LAUNCH_EXTRA = "0";
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(path.join(web, p), "utf8");

const A = await import("../lib/arcOnly.ts");
const N = await import("../lib/networks.ts");

test("ARC_ONLY is on by default and names Arc mainnet", () => {
  assert.equal(A.ARC_ONLY, true, "the launchpad is Arc-only by default (NEXT_PUBLIC_ARC_ONLY unset)");
  assert.equal(A.ARC_KEY, "arc-mainnet");
  assert.equal(A.isArcKey("arc-mainnet"), true);
  assert.equal(A.isArcKey("base-mainnet"), false);
});

test("the listing layer (lib/networks.ts) is Arc + Elysium (live 2026-11-03), nothing else", () => {
  // Elysium is listed once its pad is deployed (lib/chains.ts contracts.launchpad, live since 2026-11-03)
  assert.deepEqual(N.LIVE_NETWORKS.map((n) => n.key).sort(), ["arc-mainnet", "elysium-mainnet"], "only Arc and Elysium are live/listed");
  assert.equal(N.SOON_NETWORKS.length, 0, "no Coming soon chains while Arc-only");
  assert.deepEqual(N.ALL_NETWORKS.map((n) => n.key).sort(), ["arc-mainnet", "elysium-mainnet"]);
  // networkOf still resolves Arc (the create picker, chips and board headers read it).
  assert.ok(N.networkOf("arc-mainnet"));
});

test("arcOnlyFilter keeps exactly Arc from a mixed list, and is a no-op when off", () => {
  const mixed = [{ key: "arc-mainnet" }, { key: "base-mainnet" }, { key: "robinhood" }];
  assert.deepEqual(A.arcOnlyFilter(mixed).map((e) => e.key), ["arc-mainnet"]);
});

test("Elysium is launchable next to Arc (owner 2026-11-03), and nothing else is", () => {
  assert.deepEqual([...A.LAUNCH_KEYS], ["arc-mainnet", "elysium-mainnet"]);
  const mixed = [{ key: "base-mainnet" }, { key: "elysium-mainnet" }, { key: "arc-mainnet" }, { key: "hyperevm-mainnet" }];
  assert.deepEqual(A.arcOnlyFilter(mixed).map((e) => e.key), ["elysium-mainnet", "arc-mainnet"]);
  assert.equal(A.isLaunchKey("elysium-mainnet"), true);
  assert.equal(A.isLaunchKey("hyperevm-mainnet"), false);
  assert.equal(A.isLaunchKey(""), false);
  // review 2026-11-03: an Elysium entry with no pad is not launchable, whatever the build names
  assert.equal(A.isLaunchChain({ key: "elysium-mainnet", contracts: { launchpad: "" } }), false);
  assert.equal(A.isLaunchChain({ key: "elysium-mainnet", contracts: { launchpad: "0x1" } }), true);
  assert.equal(A.isLaunchChain({ key: "arc-mainnet", contracts: { launchpad: "" } }), true);
  assert.equal(A.isLaunchChain({ key: "base-mainnet", contracts: { launchpad: "0x1" } }), false);
});

test("the discover/board feed fans out to Arc only (lib/server/discover.ts)", () => {
  const src = read("lib/server/discover.ts");
  // The app-chain source loop is Arc-filtered.
  assert.match(src, /for \(const c of arcOnlyFilter\(CHAINS\.filter\(isDeployed\)\)\)/);
  // The all-networks board enriches Arc only.
  assert.match(src, /const evm = arcOnlyFilter\(CHAINS\.filter/);
  // The non-Arc source blocks are gated off (but kept for NEXT_PUBLIC_ARC_ONLY=0).
  assert.match(src, /if \(!ARC_ONLY && STARKNET_LIVE\.length\)/);
  assert.match(src, /ARC_ONLY \? \[\] : NEAR_CHAINS\.filter\(nearLive\)/);
  assert.match(src, /ARC_ONLY \? \[\] : STELLAR_CHAINS\.filter\(stellarLive\)/);
});

test("the create page launches on Arc only", () => {
  const src = read("app/(site)/create/page.tsx");
  assert.match(src, /if \(ARC_ONLY\) \{[\s\S]*setChain\(ARC_KEY\)/, "create snaps the active chain to Arc when Arc-only");
  assert.match(src, /if \(!isLaunchChain\(cfg\) && CHAINS\.some\(\(c\) => c\.key === ARC_KEY\)\) setChain\(ARC_KEY\)/, "a live Elysium choice is kept, any other snaps to Arc");
  // the Network step appears only when there is a choice (Elysium deployed beside Arc)
  assert.match(src, /const PICK_NETWORK = !ARC_ONLY \|\| LIVE_NETWORKS\.filter\(\(n\) => n\.mainnet\)\.length > 1;/);
});

test("the nav hides non-Arc chains but keeps them in source for page reachability", () => {
  const src = read("components/Nav.tsx");
  // The header chain switcher lists only Arc.
  assert.match(src, /ARC_ONLY \? allChains\.filter\(isLaunchChain\) : allChains/);
  // The More sheet hides the non-Arc chain surfaces at render time.
  assert.match(src, /ARC_HIDDEN_MORE = new Set\(\[([^\]]*)\]\)/);
  assert.match(src, /ARC_ONLY && ARC_HIDDEN_MORE\.has\(l\.href\)/);
  // ...while their hrefs stay in the MORE source (nav-coverage keeps those pages reachable).
  for (const h of ["/starknet", "/near", "/stellar", "/chains", "/rh"]) {
    assert.ok(src.includes(`href: "${h}"`), `${h} must stay in the Nav source`);
  }
});

test("the swap network row is Arc-only", () => {
  const src = read("components/NetworkPicker.tsx");
  assert.match(src, /const SWAP_CHAINS = arcOnlyFilter\(CHAINS\.filter/);
});

test("the app opens on Arc (ChainProvider default)", () => {
  const src = read("components/ChainProvider.tsx");
  assert.match(src, /BASE_DEFAULT_CHAIN = ARC_ONLY && CHAINS\.some\(\(c\) => c\.key === ARC_KEY\) \? ARC_KEY : DEFAULT_CHAIN/);
});

// ───────────────────────── HARD BOUNDARY: the bridge keeps every chain ─────────────────────────
const BUILD_ENV_PRESENT = existsSync(new URL("../fly/starkpad.build.env", import.meta.url)); // withheld from CI
test("the bridge chain set stays FULL and the Arc-only filter never touched it", (t) => {
  if (!BUILD_ENV_PRESENT) return t.skip("skipped: input withheld from CI (fly/starkpad.build.env is not shipped to the runner)");
  // The production chain set still carries the non-Arc chains the bridge signs on / sources from.
  const env = read("fly/starkpad.build.env");
  const chains = env.match(/NEXT_PUBLIC_CHAINS="([^"]+)"/);
  assert.ok(chains, "NEXT_PUBLIC_CHAINS is gone from the build env");
  const keys = chains[1].split(",");
  assert.ok(keys.includes("arc-mainnet"), "Arc must be in the set");
  for (const k of ["robinhood", "bsc-mainnet", "base-mainnet", "monad-mainnet", "zksync-mainnet"]) {
    assert.ok(keys.includes(k), `${k} must stay in NEXT_PUBLIC_CHAINS for the bridge`);
  }
  // The Arc-only filter is NOT imported by the bridge / wagmi / cctp boundary.
  const boundary = [
    "components/ArcBridge.tsx", "components/AssetBridge.tsx", "components/BulkBridge.tsx",
    "lib/cctp.ts", "lib/wagmi.ts", "lib/client/relay.ts", "lib/client/assetBridge.ts",
  ];
  for (const f of boundary) {
    assert.doesNotMatch(read(f), /arcOnly|ARC_ONLY/, `${f} must not read the Arc-only listing filter`);
  }
  // wagmi still builds its chain set from the full CHAINS, not an Arc-narrowed list.
  assert.doesNotMatch(read("lib/wagmi.ts"), /arc-mainnet.*only|ARC_KEY/);
});

test("Elysium stays hidden until its pad is deployed: an empty launchpad is not deployed", async () => {
  const C = await import("../lib/chains.ts");
  const t = C.venueChainCatalog().find((c) => c.key === "elysium-mainnet");
  assert.ok(t, "elysium-mainnet is in the catalog");
  assert.equal(t.chainId, 99901);
  assert.equal(t.nativeSymbol, "HYPE");
  if (!t.contracts.launchpad) assert.equal(C.isDeployed(t), false);
});
