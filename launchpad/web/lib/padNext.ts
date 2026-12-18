/** THE PAD SWITCH: move a chain's NEW launches to a freshly deployed pad, and back, by editing one data file.
 *
 *  `lib/generated/evmPadNext.json` maps a chain key to the manifest the /owner "Anti-snipe pad" card prints once
 *  the deployed stack has passed every check. With an entry, the chain's config reads as if the deploy rewire had
 *  run: the new pad is `launchpad` (with ITS router, locker, graduator, presale vault and bundler) and the pad it
 *  replaces moves to the front of `legacyLaunchpads`, so every token it launched keeps resolving to it through
 *  lib/padWiring.ts and keeps trading there. Nothing migrates.
 *
 *  REVERT = delete the entry. The old pad is `launchpad` again for new launches. Tokens already launched on the new
 *  pad would then need it listed in `legacyLaunchpads` to stay visible, so a revert AFTER real launches keeps the
 *  entry and sets `"revert": true` instead: same file, one field, and both pads' tokens stay readable.
 *
 *  A manifest only applies on top of the pad it was built against (`replaces`). If the chain's own config has
 *  moved on, a stale entry does nothing instead of pointing launches at a pad nobody meant.
 *
 *  The same map can also come from the build variable NEXT_PUBLIC_EVM_PAD_NEXT (a JSON object, same shape); an
 *  entry there wins over the file. That is the switch that needs no source edit: set it for the release, unset it
 *  to revert.
 *
 *  Pure data + pure functions: no imports from lib/chains.ts (it imports this). */
import padNextJson from "./generated/evmPadNext.json";
export interface PadNext {
  launchpad: string;
  /** The chain's current `contracts.launchpad` when the manifest was made. */
  replaces: string;
  router: string;
  locker: string;
  presaleVault?: string;
  bundler?: string;
  curveGraduator?: string;
  curveV2Locker?: string;
  platformSupply?: string;
  /** The new pad's MIN_CURVE_VIRTUAL_BASE(), wei, decimal string. */
  minVirtualBase?: string;
  /** Keep the new pad readable (legacy) but send new launches to the old pad again. */
  revert?: boolean;
}

interface Switchable {
  contracts: {
    launchpad: string; router: string; locker: string; presaleVault?: string; bundler?: string;
    curveGraduator?: string; curveV2Locker?: string; platformSupply?: string; legacyLaunchpads?: string[];
    /** The bundler and presale vault of pads that are no longer current, keyed by lower-case pad address. Each
     *  bundler and vault is bound to ONE pad for ever, so a token of a replaced pad must keep using that pad's
     *  own (lib/padTools.ts). A pad's router, locker and graduator are read from the pad itself; these two are
     *  not readable from it, so the switch writes them down here. */
    padTools?: Record<string, { bundler?: string; presaleVault?: string }>;
  };
  curveCustom?: { minVirtualBase: string };
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/;
const isAddr = (a: unknown): a is string => typeof a === "string" && ADDR.test(a) && !ZERO.test(a);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Why a manifest would be ignored, or "" when it is usable. */
export function padNextProblem(d: Switchable, n: unknown): string {
  if (!n || typeof n !== "object") return "no manifest";
  const m = n as PadNext;
  for (const f of ["launchpad", "replaces", "router", "locker"] as const) if (!isAddr(m[f])) return `${f} is not an address`;
  for (const f of ["presaleVault", "bundler", "curveGraduator", "curveV2Locker", "platformSupply"] as const) {
    if (m[f] !== undefined && !isAddr(m[f])) return `${f} is not an address`;
  }
  if (m.minVirtualBase !== undefined && !/^[1-9]\d{0,40}$/.test(m.minVirtualBase)) return "minVirtualBase is not a wei amount";
  if (same(m.launchpad, m.replaces)) return "launchpad equals the pad it replaces";
  if (!same(m.replaces, d.contracts.launchpad)) return "built against a different current pad";
  return "";
}

/** The chain config with the switch applied. Returns `d` itself (same object) when there is nothing to apply. */
export function applyPadNext<D extends Switchable>(d: D, n: PadNext | undefined | null): D {
  if (padNextProblem(d, n)) return d;
  const m = n as PadNext;
  const legacy = (d.contracts.legacyLaunchpads ?? []).filter((a) => !same(a, m.launchpad) && !same(a, d.contracts.launchpad));
  const toolsOf = (bundler?: string, presaleVault?: string) => ({ ...(bundler ? { bundler } : {}), ...(presaleVault ? { presaleVault } : {}) });
  if (m.revert) {
    // New launches stay on the current pad; the new pad's tokens stay readable and keep the new pad's own tools.
    return {
      ...d,
      contracts: {
        ...d.contracts, legacyLaunchpads: [m.launchpad, ...legacy],
        padTools: { ...d.contracts.padTools, [m.launchpad.toLowerCase()]: toolsOf(m.bundler, m.presaleVault) },
      },
    };
  }
  return {
    ...d,
    // The floor belongs to the CURRENT pad: the new pad's own, or none at all (never the old pad's).
    curveCustom: m.minVirtualBase ? { minVirtualBase: m.minVirtualBase } : undefined,
    contracts: {
      ...d.contracts,
      launchpad: m.launchpad,
      router: m.router,
      locker: m.locker,
      // Bound to ONE pad each: the old pad's must not be offered for a launch on the new one.
      presaleVault: m.presaleVault,
      bundler: m.bundler,
      curveGraduator: m.curveGraduator,
      curveV2Locker: m.curveV2Locker,
      platformSupply: m.platformSupply,
      legacyLaunchpads: [d.contracts.launchpad, ...legacy],
      // the pad being replaced keeps ITS bundler and vault for its own tokens
      padTools: { ...d.contracts.padTools, [d.contracts.launchpad.toLowerCase()]: toolsOf(d.contracts.bundler, d.contracts.presaleVault) },
    },
  };
}

/** A JSON object of chain key -> manifest, or {} for anything else. Never throws: a broken variable switches nothing. */
export function parsePadNextEnv(raw: string | undefined): Record<string, PadNext> {
  if (!raw || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, PadNext>) : {};
  } catch {
    return {};
  }
}

/** Every pad switch in force for this build: the file, then the build variable on top. */
export const PAD_NEXT: Record<string, PadNext | undefined> = {
  ...(padNextJson as Record<string, PadNext>),
  ...parsePadNextEnv(process.env.NEXT_PUBLIC_EVM_PAD_NEXT),
};
