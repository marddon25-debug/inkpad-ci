// Read a token's LIVE Arc fees without knowing which launcher it came from. Read-only: no signing, no sends.
//
// Two on-chain fee-hook shapes exist on Arc mainnet:
//  - DYN: the combined launcher (ArcV4LauncherDyn) + ArcDynFeeHook. DIRECTIONAL: buyFeeBps / sellFeeBps per token,
//    registered in feeConfigOf(token).set. Read via readLiveFees (lib/arcDynFee.ts).
//  - LEGACY SYMMETRIC: ArcFeeHook (tax-split launcher + the first v4 launcher). ONE fee for both sides, from
//    feeBpsOf(token) -> (platformBps, creatorBps). The directional getters REVERT on these hooks, so they are never
//    called on them.
//
// Pool-HOOK discovery: pump-launcher lib/arc/anyTokenRoute.ts does NOT port cleanly (it is built on its own
// ArcRpc/eth_call + pinned-block types, and it deliberately never discovers hooked v4 pools: it only routes hooks=0
// pools and v3 factory pools). So this resolver uses a KNOWN-HOOK PROBE instead: the hook is confirmed by the hook's
// own per-token registry (feeConfigOf.set on the dyn hook, quoteOf(token) != 0 on a legacy hook), never by guessing.
// A caller that already knows the hook (e.g. from launcher.hook()/keyOf(token).hooks, or the PoolKey) can pass it as
// `pool` to skip probing.
import { getAddress, zeroAddress, type Abi, type Address } from "viem";
import { arcDynFeeHookAbi, readLiveFees, type ArcLiveFees } from "./arcDynFee";

/** ArcDynFeeHook, wired to the combined launcher ArcV4LauncherDyn 0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34. */
export const ARC_DYN_FEE_HOOK: Address = getAddress("0x043eFE7c1f5F20e87f7b01ba6068029a018e6044");
/** ArcDynFeeHookAS, wired to the anti-snipe launcher ArcV4LauncherAS 0x39A8F2ca509596e60C10bE200c98a87E4484A52e.
 *  Same directional getters + feeConfigOf layout (index 4 = set) as the Dyn hook, plus the opening premium. */
export const ARC_DYN_FEE_HOOK_AS: Address = getAddress("0x8b752B43cD08Be78757CF90589e7A91C7b582044");
/** ArcDynFeeHookAS of the 90-day claim-window launcher 0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40 (2026-10-24). */
export const ARC_DYN_FEE_HOOK_ASX: Address = getAddress("0x31091B325fC8675A03bB8B4e3302f93005792044");
/** Directional (dyn-shape) hooks, probe order: newest first (ASX, AS, Dyn). */
export const ARC_DYN_FEE_HOOKS: readonly Address[] = [ARC_DYN_FEE_HOOK_ASX, ARC_DYN_FEE_HOOK_AS, ARC_DYN_FEE_HOOK];
const OPENING_PREMIUM_ABI = [
  { type: "function", name: "currentOpeningPremiumBps", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
] as const;
/** ArcFeeHook of the tax-split launcher 0xFdF0... (symmetric fee). */
export const ARC_LEGACY_HOOK_TAXSPLIT: Address = getAddress("0xb9c4183A4a43FFe8E83107ABBCCB9aeefc662044");
/** ArcFeeHook of the first v4 launcher 0x4017... (symmetric fee). */
export const ARC_LEGACY_HOOK_V4: Address = getAddress("0x4408ddA3a1037c41B5980DBe8210eD758c4E2044");
/** Probe order for legacy hooks (newest first). */
export const ARC_LEGACY_FEE_HOOKS: readonly Address[] = [ARC_LEGACY_HOOK_TAXSPLIT, ARC_LEGACY_HOOK_V4];

/** Minimal ArcFeeHook ABI (contracts/src/arc/ArcFeeHook.sol): the symmetric fee + the per-token registry marker. */
export const arcFeeHookAbi = [
  {
    type: "function", name: "feeBpsOf", stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [{ name: "platformBps", type: "uint256" }, { name: "creatorBps", type: "uint256" }],
  },
  {
    // Cumulative taken + pending escrow (accounting, NOT a rate). Kept for the owner page; the resolver does not use it.
    type: "function", name: "feesOf", stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [
      { name: "platformInToken", type: "uint256" }, { name: "creatorInToken", type: "uint256" },
      { name: "platformInQuote", type: "uint256" }, { name: "creatorInQuote", type: "uint256" },
      { name: "pendingPlatformToken", type: "uint256" }, { name: "pendingCreatorToken", type: "uint256" },
      { name: "pendingPlatformQuote", type: "uint256" }, { name: "pendingCreatorQuote", type: "uint256" },
    ],
  },
  {
    // Set by register(); nonzero = this hook owns the token's pool.
    type: "function", name: "quoteOf", stateMutability: "view",
    inputs: [{ name: "", type: "address" }],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

const FEE_CONFIG_OF_ABI = arcDynFeeHookAbi as Abi;

/** Same reader shape as readLiveFees (any viem publicClient.readContract-shaped function). */
export type ArcFeeRead = (args: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }) => Promise<unknown>;

export type ArcResolvedFees = {
  shape: "dyn" | "legacy-symmetric";
  hook: Address;
  /** dyn only: total (platform + creator) fee on BUYS / SELLS, bps. */
  buyBps?: number;
  sellBps?: number;
  /** legacy-symmetric only: total (platform + creator) fee, same both sides, bps. */
  feeBps?: number;
  /** AS hook only: the anti-snipe opening premium on BUYS right now (bps, decays to 0; NOT in buyBps). */
  openingPremiumBps?: number;
  /** dyn: the full platform/creator split per side. */
  live?: ArcLiveFees;
  /** legacy-symmetric: the split of feeBps. */
  platformBps?: number;
  creatorBps?: number;
};

export class ArcFeeResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArcFeeResolveError";
  }
}

const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

/**
 * Resolve a token's live fees across both Arc hook shapes. `pool` is an optional hook hint: the pool's hooks address
 * or a PoolKey-like `{ hooks }`. A hint that is not one of the known hooks is ignored (we never trust an unknown
 * address's fee getters) and the known-hook probe runs instead.
 * Throws ArcFeeResolveError when no known hook has the token registered; it never returns a silent 0.
 */
export async function resolveArcTokenFees(
  read: ArcFeeRead,
  token: Address,
  pool?: Address | { hooks: Address },
): Promise<ArcResolvedFees> {
  const t = getAddress(token);
  const hintRaw = typeof pool === "string" ? pool : pool?.hooks;
  const hint = hintRaw ? getAddress(hintRaw) : undefined;
  const hintIsDyn = hint !== undefined && ARC_DYN_FEE_HOOKS.some((h) => same(h, hint));
  const hintIsLegacy = hint !== undefined && ARC_LEGACY_FEE_HOOKS.some((h) => same(h, hint));

  // (b) dyn: the hook itself says whether it holds this token's directional config. A hint that is
  // neither list's (the Uni-stock pair launcher's own dyn-shape hook) is probed first, then the known dyn hooks.
  const hintIsOther = hint !== undefined && !hintIsDyn && !hintIsLegacy;
  if (hint === undefined || hintIsDyn || hintIsOther) {
    for (const dynHook of hintIsDyn ? [hint as Address] : hintIsOther ? [hint as Address, ...ARC_DYN_FEE_HOOKS] : ARC_DYN_FEE_HOOKS) {
      let set = false;
      try {
        const cfg = (await read({ address: dynHook, abi: FEE_CONFIG_OF_ABI, functionName: "feeConfigOf", args: [t] })) as readonly unknown[];
        set = Boolean(cfg?.[4]);
      } catch {
        set = false;
      }
      if (!set) continue;
      const live = await readLiveFees(read, dynHook, t);
      const out: ArcResolvedFees = { shape: "dyn", hook: dynHook, buyBps: live.totalBuyBps, sellBps: live.totalSellBps, live };
      if (same(dynHook, ARC_DYN_FEE_HOOK_AS)) {
        try {
          out.openingPremiumBps = Number(await read({ address: dynHook, abi: OPENING_PREMIUM_ABI as unknown as Abi, functionName: "currentOpeningPremiumBps", args: [t] }));
        } catch { /* unread: left undefined, never a silent 0 */ }
      }
      return out;
    }
    if (hintIsDyn) throw new ArcFeeResolveError(`Token ${t} has no fee config on the Arc dyn fee hook ${hint}; its fees could not be read.`);
  }

  // (c) legacy symmetric: confirm the hook owns the token (quoteOf != 0), then read feeBpsOf.
  const candidates = hintIsLegacy ? [hint as Address] : ARC_LEGACY_FEE_HOOKS;
  for (const hook of candidates) {
    try {
      const quote = (await read({ address: hook, abi: arcFeeHookAbi as unknown as Abi, functionName: "quoteOf", args: [t] })) as string;
      if (!quote || same(quote as Address, zeroAddress)) continue;
      const [p, c] = (await read({ address: hook, abi: arcFeeHookAbi as unknown as Abi, functionName: "feeBpsOf", args: [t] })) as readonly [bigint, bigint];
      const platformBps = Number(p);
      const creatorBps = Number(c);
      return { shape: "legacy-symmetric", hook, feeBps: platformBps + creatorBps, platformBps, creatorBps };
    } catch {
      continue; // not this hook's token (or the read failed): try the next known hook
    }
  }

  // (d) nothing resolved: say so.
  throw new ArcFeeResolveError(
    `Could not resolve fees for ${t}: it is not registered on any known Arc fee hook (dyn ${ARC_DYN_FEE_HOOKS.join(", ")}, legacy ${ARC_LEGACY_FEE_HOOKS.join(", ")}) or the reads failed. Not a zero-fee token.`,
  );
}
