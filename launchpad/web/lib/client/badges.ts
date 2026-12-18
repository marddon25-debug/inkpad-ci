import { getAddress } from "viem";
import { withBase } from "@/lib/basePath";

// Shared (isomorphic) half of the platform badges. No wagmi / no server-only imports here
// ON PURPOSE: the API route and the admin console must build the signed message from the
// SAME code, or the owner signs one string and the server verifies another.
//
// TWO BADGES, TWO DIFFERENT CLAIMS. They are never merged, never implied by each other:
//   KYC    - an identity document was checked. A fact about a person.
//   VETTED - the platform looked at the project and formed a favourable view of the
//            team's intent. An OPINION about people, held by us, and it is labelled as
//            one everywhere it renders.
// Neither says the token is a good investment, and neither is a guarantee.

export type BadgeKind = "kyc" | "vetted";
export const BADGE_KINDS: BadgeKind[] = ["kyc", "vetted"];

export interface BadgeMeta {
  /** What the chip says. */
  label: string;
  /** What was actually checked. */
  what: string;
  /** The qualifier that MUST travel with the badge wherever it renders. */
  qualifier: string;
}

export const BADGES: Record<BadgeKind, BadgeMeta> = {
  kyc: {
    label: "KYC",
    what: "An identity document was checked.",
    qualifier: "An attestation, not a guarantee. DYOR.",
  },
  vetted: {
    label: "Vetted",
    what: "We reviewed the project and think the team's intent is genuine.",
    qualifier: "Our opinion of the team, not the token. Not investment advice. DYOR.",
  },
};

/**
 * The canonical message the platform owner signs.
 *
 * Binds the BADGE, the SUBJECT and the DECISION together, so a captured signature can
 * only ever do the one thing it was signed for - a revoke blob cannot be replayed as a
 * grant, and a KYC blob cannot be replayed as a Vetted grant. Same shape as the
 * kyc-fee review message.
 */
export function badgeMessage(kind: BadgeKind, subject: string, grant: boolean, issued: number): string {
  const s = getAddress(subject);
  // The KYC line stays BYTE-IDENTICAL to verificationMessage() in lib/server/verify.ts:
  // that registry is what the token cards and SafetyPanel already read, and this console
  // writes to it rather than starting a second, divergent KYC list. lib/server/badges.ts
  // asserts the two builders still agree at import.
  // `issued` (ms, signed) makes each decision single-use and ordered: an old grant cannot undo a later revoke.
  return kind === "kyc"
    ? `0xvault.fun creator verification\ncreator: ${s}\nverified: ${grant}\nissued: ${issued}`
    : `0xvault.fun vetted badge\nsubject: ${s}\ngranted: ${grant}\nissued: ${issued}`;
}

export interface BadgeState {
  kyc: boolean;
  vetted: boolean;
  /** When Vetted was granted (seconds), if it is held. */
  vettedAt?: number;
}

export interface AuditEntry {
  id: string;
  at: number;
  badge: BadgeKind;
  action: "grant" | "revoke";
  subject: string;
  by: string;
  /** Public: it is shown in the audit trail. */
  reason?: string;
}

/** One application row - everything the reviewer needs without opening anything else. */
export interface QueueRow {
  id: string;
  creator: string;
  chain: string;
  asset: string;
  amount: string;
  usdAtPayment: number;
  txHash: string;
  paidAt: number;
  status: "paid" | "approved" | "rejected";
  reviewedAt?: number;
  note?: string;
  /** Badges the creator holds RIGHT NOW - paying never sets these. */
  state: BadgeState;
}

export interface BadgeHolder {
  subject: string;
  state: BadgeState;
}

export interface BadgeConsole {
  owner: string;
  queue: QueueRow[];
  holders: BadgeHolder[];
  audit: AuditEntry[];
}

async function req(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(withBase(path), { cache: "no-store", ...init });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j?.error) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j;
}

/** Queue + holders + audit + the owner address, in one call. */
export async function loadBadgeConsole(): Promise<BadgeConsole> {
  const j = await req("/api/badges?action=console");
  return {
    owner: String(j.owner ?? ""),
    queue: (j.queue ?? []) as QueueRow[],
    holders: (j.holders ?? []) as BadgeHolder[],
    audit: (j.audit ?? []) as AuditEntry[],
  };
}

/** Badges held by one address - for token cards, profiles, the feed. */
export async function badgeStateOfClient(subject: string): Promise<BadgeState> {
  const j = await req(`/api/badges?action=state&subject=${encodeURIComponent(subject)}`);
  return (j.state ?? { kyc: false, vetted: false }) as BadgeState;
}

/** Submit an owner-signed decision. `signature` must cover badgeMessage(...) exactly. */
export async function submitBadgeDecision(input: {
  badge: BadgeKind;
  subject: string;
  grant: boolean;
  owner: string;
  signature: string;
  /** the ms timestamp signed into badgeMessage */
  issued: number;
  chain?: string;
  reason?: string;
}): Promise<{ state: BadgeState; entry: AuditEntry }> {
  const j = await req("/api/badges", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: input.grant ? "grant" : "revoke", ...input }),
  });
  return { state: j.state as BadgeState, entry: j.entry as AuditEntry };
}

/** Record the application decision. Separate endpoint, separate signature, and it does
 *  NOT touch a badge - a reviewed application is not a badge. */
export async function submitApplicationReview(input: {
  id: string;
  status: "approved" | "rejected";
  owner: string;
  signature: string;
  issued: number;
  chain?: string;
  note?: string;
}): Promise<void> {
  await req("/api/kyc-fee", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "review", ...input }),
  });
}

/** The message /api/kyc-fee verifies for an application review. Mirrors that route. */
export const applicationReviewMessage = (id: string, status: string, issued: number) => `0xvault.fun kyc review\nid: ${id}\nstatus: ${status}\nissued: ${issued}`;
