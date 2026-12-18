// "Vetted by STARKPad team" + "SAFU" (owner 2026-12-07): shown together on every token STARKPad's team vetted (the
// vetting list, or a vetted TEK & Soon entry carried over to its linked contract: lib/starknet/tek.ts soonCarryOver),
// on boards, search, the token page and upcoming cards. Any red flag wins and hides BOTH: a look-alike ticker or name,
// liquidity that is "Not effectively locked", or a token check that failed. Pure and import-free (node tests load it:
// scripts/starknet-vet-badges.test.mjs); components/starknet/VetBadges.tsx renders it.

export const VETTED_TEAM_LABEL = "Vetted by STARKPad team";
export const SAFU_LABEL = "SAFU";
export const SAFU_TIP = "Reviewed by the STARKPad team: contract, liquidity lock and team checked. Not financial advice.";

export interface VetFlags {
  /** look-alike: true or the imitated ticker (any truthy value hides the badges) */
  lookalike?: unknown;
  /** the LP lock check: "not-effective" hides the badges */
  lpLock?: string | null;
  /** the token check failed (not a token, unreadable contract) */
  checkFailed?: boolean;
}

/** One way for every surface (grid card, search row, boards, token page) to turn its row into the flags above:
 *  the lock verdict, a failed token check, and a look-alike given directly or as a search flag. `lookalike` stays
 *  undefined when not flagged, so VetBadges still runs the look-alike rule on the row itself. */
export function vetFlagsOf(x: { lpLock?: string | null; checkFailed?: boolean; lookalike?: unknown; flags?: readonly string[] } | null | undefined): VetFlags {
  const like = x?.lookalike || (x?.flags ?? []).find((f) => /look-?alike|not the official/i.test(f));
  return { lpLock: x?.lpLock ?? null, checkFailed: !!x?.checkFailed, ...(like ? { lookalike: like } : {}) };
}

/** Whether to show the two badges: vetted AND no flag set. */
export function vetBadgesOn(vetted: unknown, f: VetFlags | null | undefined = {}): boolean {
  if (!vetted) return false;
  if (f?.lookalike) return false;
  if (f?.lpLock === "not-effective") return false;
  if (f?.checkFailed) return false;
  return true;
}
