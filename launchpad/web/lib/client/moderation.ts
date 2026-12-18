import { keccak256, stringToHex } from "viem";
import { withBase } from "@/lib/basePath";

// Isomorphic half of feed moderation. No wagmi and no server-only imports ON PURPOSE:
// lib/server/feed.ts imports `moderationMessage` from HERE rather than keeping its own copy.
//
// That is not tidiness. A hand-mirrored signed message is exactly what silently broke every
// DAO proposal earlier in this project: the server started binding new fields and the client
// kept signing the old string, so every submission 403'd with a signature that looked valid.
// One definition, both sides, no drift.

export type ModerationAction = "remove" | "dismiss";

const digestOf = (v: unknown): string => keccak256(stringToHex(JSON.stringify(v)));

/** Binds the report, the DECISION and the note. The action is in the message so a captured
 *  "dismiss" signature cannot be replayed as a "remove". */
export function moderationMessage(reportId: string, action: ModerationAction, note: string): string {
  return `0xvault.fun moderation\nreport: ${reportId}\naction: ${action}\nnote: ${digestOf(note)}`;
}

export interface ReviewRow {
  id: string;
  post: string;
  at: number;
  reason: string;
  reports: number;
  author: string;
  authorKyc: boolean;
  token: string;
  tokenSymbol: string;
  body: string;
  links: { href: string; host: string; risky: boolean }[];
  postedAt: number;
  removed: boolean;
  resolved?: { at: number; action: ModerationAction; note: string };
}

async function req(url: string, init?: RequestInit) {
  const r = await fetch(withBase(url), init);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j;
}

export async function loadReviewQueue(state: "open" | "resolved" = "open"): Promise<{ reports: ReviewRow[]; owner: string }> {
  const j = await req(`/api/feed?action=reports&state=${state}`);
  return { reports: (j.reports ?? []) as ReviewRow[], owner: String(j.owner ?? "") };
}

export async function submitModeration(input: {
  report: string;
  decision: ModerationAction;
  note: string;
  owner: string;
  signature: string;
  chain?: string;
}): Promise<{ resolved: number }> {
  const j = await req("/api/feed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "moderate", ...input }),
  });
  return { resolved: Number(j.resolved ?? 0) };
}
