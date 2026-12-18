import "server-only";
import { kvMutate } from "./kv";

// Owner-signed decisions (creator KYC, Vetted badge, dapp review, KYC-fee review) used to sign only
// "subject + decision", so a grant signature seen once could be POSTed again after a revoke and the badge came
// back (audit 2026-11-02 SEC-2). Each decision now also signs `issued` (ms): it must be fresh, and newer than the
// last decision applied to the same subject, so a captured blob neither replays nor overwrites a later decision.

export const DECISION_MAX_AGE_MS = 10 * 60 * 1000;
const KEY = "ownerDecisionsIssued";

const stale = (msg: string) => Object.assign(new Error(msg), { status: 403, expose: true });

/** The `issued` the client signed, checked for shape + freshness (no store write). Call BEFORE the signature
 *  check so junk never costs an ERC-1271 call; call `claimOwnerDecision` AFTER it. */
export function decisionIssued(issued: unknown, now = Date.now()): number {
  const t = Number(issued);
  if (!Number.isSafeInteger(t) || t <= 0) throw stale("This decision is missing its signing time. Reload the page and sign it again.");
  if (Math.abs(now - t) > DECISION_MAX_AGE_MS) throw stale("This owner signature is more than 10 minutes old. Sign the decision again.");
  return t;
}

/** Record `issued` for `scope:subject`, refusing a repeat or an older decision. Only after the signature verified,
 *  so nobody can burn the owner's next timestamp. Entries older than the freshness window are pruned: anything that
 *  old already fails `decisionIssued`. */
export async function claimOwnerDecision(scope: string, subject: string, issued: number, now = Date.now()): Promise<void> {
  const key = `${scope}:${subject.toLowerCase()}`;
  const ok = await kvMutate<Record<string, number>, boolean>(KEY, () => ({}), (s) => {
    if ((s[key] ?? 0) >= issued) return { result: false };
    for (const [k, v] of Object.entries(s)) if (v < now - DECISION_MAX_AGE_MS) delete s[k];
    s[key] = issued;
    return { next: s, result: true };
  });
  if (!ok) throw stale("This decision was already applied, or a newer one exists. Sign it again.");
}
