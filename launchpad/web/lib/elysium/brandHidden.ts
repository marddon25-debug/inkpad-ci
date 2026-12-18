// Elysium tokens kept OFF one brand's listings (owner 2026-11-08: "let's get back to unipad on elysium, also, remove the
// elyspad token from there"): on unipad.club (every host that is not the ElysPad site), $ELYSPAD leaves the Elysium token
// list, search, the swap picker, the trending bar, the featured row and the Boxa tracker's default. Its token page stays
// reachable by direct link, and elysium.unipad.club keeps it featured. Arc's owner-token hiding is lib/feedHidden.ts; this
// is the Elysium/brand one. Reversible: NEXT_PUBLIC_ELYSPAD_ON_UNIPAD=1 lists it on unipad.club again. Pure (no React, no
// fetch): tested in scripts/elysium-brand-hidden.test.mjs.
import { isElyspadHost } from "@/lib/site";

/** Hidden from UniPad's (non-ElysPad) hosts: address -> the launchpad the index files it under (its counts come out too). */
const HIDDEN: ReadonlyMap<string, string> = new Map(
  (process.env.NEXT_PUBLIC_ELYSPAD_ON_UNIPAD ?? "") === "1" ? [] : [["0x75fd3a84395a642597447126846ae00d58f10d57", "elyspad"]],
);
export const HIDDEN_ON_UNIPAD: ReadonlySet<string> = new Set(HIDDEN.keys());

/** True when `address` must not be listed on `host` (a host header may carry a port; no host = not the ElysPad site). */
export function hiddenOnHost(host: string | null | undefined, address: string): boolean {
  return !isElyspadHost(host) && HIDDEN.has(String(address).toLowerCase());
}

type ListLike = { tokens?: { address: string }[]; counts?: Record<string, number>; total?: number };
/** The Elysium token list (elyspad-api /api/tokens) as `host` shows it: hidden tokens dropped from the page, and taken out
 *  of the index-wide counts (the "All" total and launchpad chips) so a chip never offers a token the list won't show.
 *  Returns the same object on the ElysPad site. */
export function filterListForHost<T extends ListLike>(list: T, host: string | null | undefined): T {
  if (isElyspadHost(host) || !HIDDEN.size || !list || !Array.isArray(list.tokens)) return list;
  const tokens = list.tokens.filter((t) => !HIDDEN.has(String(t.address).toLowerCase()));
  const dropped = list.tokens.length - tokens.length;
  let counts = list.counts;
  if (counts && typeof counts.all === "number") {
    counts = { ...counts };
    for (const lp of HIDDEN.values()) {
      if (typeof counts[lp] !== "number" || counts[lp] <= 0) continue; // not in the index (yet): nothing to take out
      counts.all = Math.max(0, counts.all - 1);
      counts[lp] -= 1;
      if (!counts[lp]) delete counts[lp];
    }
  }
  return {
    ...list,
    tokens,
    ...(counts ? { counts } : {}),
    ...(typeof list.total === "number" ? { total: Math.max(0, list.total - dropped) } : {}),
  };
}
