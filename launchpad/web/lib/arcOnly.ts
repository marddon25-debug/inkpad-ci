// ARC-ONLY LAUNCHPAD (owner decision 2026-10-22).
//
// The whole launchpad shows and launches on Arc (chainId 5042, "arc-mainnet") only. Every
// surface that LISTS chains for DISCOVERY, CREATION or NAVIGATION is filtered to Arc here:
// lib/networks.ts (LIVE_NETWORKS / SOON_NETWORKS - the main lever), the discover/board feed
// (lib/server/discover.ts), the create network step, the nav's chain switcher and More sheet,
// and the swap network row.
//
// THIS IS A LISTING / UI FILTER ONLY. It deliberately does NOT narrow NEXT_PUBLIC_CHAINS, the
// wagmi chain set (lib/wagmi.ts) or lib/chains.ts's CHAINS: the BRIDGE still needs every chain
// to sign on and move between, so those stay full. The other-chain token / terminal PAGES also
// keep working when hit directly - they are just no longer surfaced in discovery/create/nav.
//
// Flip the whole thing off with NEXT_PUBLIC_ARC_ONLY=0 (defaults on when unset). The var is
// NEXT_PUBLIC_, so it is inlined into both the server and the browser bundle and the same value
// is seen everywhere. Client-safe: no server imports.
export const ARC_ONLY = (process.env.NEXT_PUBLIC_ARC_ONLY ?? "1") !== "0";

/** The one chain the Arc-only launchpad shows and launches on. */
export const ARC_KEY = "arc-mainnet";

/** True for the Arc mainnet chain key (used to keep exactly Arc in a listing). */
export const isArcKey = (key: string | null | undefined): boolean => key === ARC_KEY;

/** Elysium (99901, Kinetiq's Hyperliquid L2): launchable NEXT TO Arc (owner, 2026-11-03: "add elysium as another
 *  chain than arc on the launchpad"), and ElysPad's own chain. Still listed only once its pad is deployed and the
 *  build names it (lib/chains.ts isDeployed + NEXT_PUBLIC_CHAINS), so a build without it is exactly Arc-only. */
export const ELYSIUM_KEY = "elysium-mainnet";

/** THE ONE SWITCH for listing more EVM pad chains next to Arc + Elysium (owner-approved 2026-11-12: Robinhood Chain
 *  and BNB Chain, on the pads already deployed there; every flow was proven on a fork of each chain first,
 *  scripts/launch-extra-fork.test.mjs). NEXT_PUBLIC_LAUNCH_EXTRA: unset, "0", "off" or "" = none, i.e. exactly the
 *  Arc + Elysium launchpad; "1" = both; a comma list picks a subset. Only chains in LAUNCH_EXTRA_ALLOWED can be named (a typo or
 *  an unproven chain is ignored, never listed). A listed chain still needs its pad deployed and the build to serve it
 *  (isLaunchChain + NEXT_PUBLIC_CHAINS), exactly like Elysium.
 *  OPT-IN (coordinator 2026-11-12): unset = none, so a build that does not name the switch is exactly Arc + Elysium;
 *  "1" / "on" / "all" = both, or name them ("robinhood,bsc-mainnet"). */
export const LAUNCH_EXTRA_ALLOWED: readonly string[] = ["robinhood", "bsc-mainnet"];
export function parseLaunchExtra(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const t = raw.trim().toLowerCase();
  if (!t || t === "0" || t === "off" || t === "false" || t === "none") return [];
  if (t === "1" || t === "on" || t === "true" || t === "all") return [...LAUNCH_EXTRA_ALLOWED];
  const want = t.split(",").map((s) => s.trim()).filter(Boolean);
  return LAUNCH_EXTRA_ALLOWED.filter((k) => want.includes(k));
}
/** The extra launch chains this build lists (default: none). */
export const LAUNCH_EXTRA_KEYS: readonly string[] = parseLaunchExtra(process.env.NEXT_PUBLIC_LAUNCH_EXTRA);
export const isExtraLaunchKey = (key: string | null | undefined): boolean => !!key && LAUNCH_EXTRA_KEYS.includes(key);

/** The chains the launchpad shows and launches on while ARC_ONLY is on: Arc, plus Elysium, plus LAUNCH_EXTRA_KEYS. */
export const LAUNCH_KEYS: readonly string[] = [ARC_KEY, ELYSIUM_KEY, ...LAUNCH_EXTRA_KEYS];
export const isLaunchKey = (key: string | null | undefined): boolean => !!key && LAUNCH_KEYS.includes(key);

/** A launch chain the app can actually launch on: Arc (its own launchers, always), or Elysium / an extra chain once its
 *  pad address is filled in. A build may name an undeployed chain (lib/chains.ts "serving UNDEPLOYED"); this keeps it out of the
 *  switcher, the saved choice and the create page until then. */
export const isLaunchChain = (c: { key: string; contracts?: { launchpad?: string } } | null | undefined): boolean =>
  !!c && isLaunchKey(c.key) && (c.key === ARC_KEY || !!c.contracts?.launchpad?.trim());

/** Keep only the launch chains (Arc, Elysium, LAUNCH_EXTRA_KEYS) in a list of chain-like entries, but only when ARC_ONLY is on. */
export function arcOnlyFilter<T extends { key: string }>(list: T[]): T[] {
  return ARC_ONLY ? list.filter((e) => isLaunchKey(e.key)) : list;
}
