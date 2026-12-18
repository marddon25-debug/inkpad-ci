// WHEN THE V3/LP MARKET TYPE MAY BE OFFERED (audit A-1, re-checked on forks 2026-12-05).
//
// The v3 pads live on Robinhood Chain, BNB Chain, Base and Monad predate the A-1 fix: the next launch token's address
// is the pad's nonce, so anyone can create and initialize its v3 pool at an extreme price before the launch.
// Reproduced on forks of Robinhood (0xdFF7…f35E) and BNB Chain (0xe359…f3B8): after that pre-initialization the form's
// own V3/LP call (launchAt + a 0.01 opening buy) took 99.9999% of the supply and left the locked LP almost empty (an
// untouched launch: 0.4952%). The current Launchpad.sol forces the opening price (contracts/test/AuditPreInitV3LP.t.sol,
// and on forks: scripts/v3lp-preinit-fork.test.mjs).
//
// On the launchpad's extra chains (Robinhood, BNB Chain) V3/LP is therefore keyed to THE PAD SWITCH (lib/padNext.ts):
// it is offered only while the chain's active pad is the new pad its manifest names (deployed from /owner, "Anti-snipe
// pad", from the fixed Launchpad.sol), and only while NEXT_PUBLIC_LAUNCH_EXTRA lists the chain. The old pad, a legacy
// pad, a reverted switch or a stale manifest keep it hidden. Base and Monad stay hidden as before (no switch wired).
// Client-safe: no server imports.
import { LAUNCH_EXTRA_ALLOWED, LAUNCH_EXTRA_KEYS } from "@/lib/arcOnly";
import { PAD_NEXT, type PadNext } from "@/lib/padNext";

/** Chains outside the pad switch whose live v3 pad is still exposed (unchanged from before). */
const EXPOSED_CHAINS: ReadonlySet<string> = new Set(["base-mainnet", "monad-mainnet"]);

/** True when V3/LP must stay hidden on this chain. `next` = the chain's pad-switch manifest, `extra` = the listed extra
 *  chains (both default to this build's). The chain config is the one lib/chains.ts serves, i.e. with the switch applied. */
export function v3lpBlocked(
  c: { key: string; contracts: { launchpad?: string } },
  next: PadNext | undefined = PAD_NEXT[c.key],
  extra: readonly string[] = LAUNCH_EXTRA_KEYS,
): boolean {
  if (EXPOSED_CHAINS.has(c.key)) return true;
  if (!LAUNCH_EXTRA_ALLOWED.includes(c.key)) return false; // not a pad-switch chain: unchanged
  if (!extra.includes(c.key)) return true; // not listed
  const active = (c.contracts.launchpad ?? "").trim().toLowerCase();
  return !(next && !next.revert && typeof next.launchpad === "string" && active !== "" && next.launchpad.trim().toLowerCase() === active);
}
