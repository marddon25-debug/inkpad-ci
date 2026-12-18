import { getAddress } from "viem";
import { withBase } from "@/lib/basePath";
import type { BadgeState } from "@/lib/client/badges";

// Shared (isomorphic) half of the KOL desk. No wagmi / no server-only imports here ON
// PURPOSE: the API route and the UI must build the signed messages from the SAME code,
// or one side signs a string the other never verifies. Same split as lib/client/badges.ts.
//
// WHAT THIS IS. Projects pay creators to talk about their token. That is advertising, and
// the honest name for it is PAID PROMOTION - every surface that renders a campaign says so
// in full, not in grey 9px type. Approving a KOL means we checked their application and
// spoke to them. It says nothing about any token they post about.
//
// WHAT WE DELIBERATELY DO NOT BUILD: a leaderboard ranking KOLs by the price performance
// of the tokens they promoted. That pays people to pump. The only performance number here
// is DELIVERY - did they ship the deliverables the project agreed to pay for.

export type KolStatus = "pending" | "call-scheduled" | "approved" | "rejected";
export type KolReviewAction = "schedule" | "call-held" | "approve" | "reject";
export type CampaignStatus = "draft" | "funded" | "live" | "ended" | "cancelled";
export type CampaignAction = "fund" | "golive" | "delivered" | "cancel";

/** The call gate. Booking a slot is not holding one, so those are two different fields. */
export interface KolCall {
  /** Proposed slot, ABSOLUTE UTC seconds. Never a local string - reviewers are not in one timezone. */
  at: number;
  /** Where the applicant books/joins. A link, not a scheduler integration. */
  url?: string;
  setAt: number;
  /** Set only once the call actually happened. Approval is impossible without it. */
  heldAt?: number;
}

export interface KolApplication {
  id: string;
  /** The applicant, proven by signature. */
  wallet: string;
  handle: string;
  /** A public profile a reviewer can open and check. Required - a claim with no link is noise. */
  profileUrl: string;
  /** Self-reported audience. Labelled as self-reported everywhere it renders. */
  reach: number;
  past: string;
  rateUsd: number;
  /** Where a project pays them. */
  payout: string;
  chain: string;
  status: KolStatus;
  createdAt: number;
  call?: KolCall;
  decidedAt?: number;
  decidedBy?: string;
  note?: string;
}

/** Delivery, not price. See the note at the top of this file. */
export interface KolStats {
  campaigns: number;
  delivered: number;
}

export interface KolView extends KolApplication {
  badges: BadgeState;
  stats: KolStats;
}

export interface Campaign {
  id: string;
  chain: string;
  token: string;
  symbol: string;
  /** The project paying. Proven by signature. */
  project: string;
  /** Approved KOL wallets on this campaign. */
  kols: string[];
  budgetUsd: number;
  deliverables: string;
  /** Absolute UTC seconds. */
  startAt: number;
  endAt: number;
  status: CampaignStatus;
  createdAt: number;
  /** Funding proof supplied by the project. A tx hash we can open, NOT escrow. */
  fundingTx?: string;
  fundedAt?: number;
  liveAt?: number;
  /** The owner who checked the funding proof before go-live. */
  liveBy?: string;
  deliveredAt?: number;
  cancelledAt?: number;
}

export interface CampaignView extends Campaign {
  /** Resolved for display so a card does not have to cross-reference the KOL list. */
  kolHandles: { wallet: string; handle: string }[];
  /** `status`, except a live campaign past its end date reads as ended. */
  phase: CampaignStatus;
}

export interface KolBrowse {
  owner: string;
  kols: KolView[];
  campaigns: CampaignView[];
}
export interface KolConsole {
  owner: string;
  applications: KolView[];
  campaigns: CampaignView[];
}
export interface KolMine {
  owner: string;
  application: KolView | null;
  campaigns: CampaignView[];
}

/** The single sentence that must travel with every campaign surface. */
export const PAID_PROMO = "PAID PROMOTION - this project paid these creators to post about its token.";
/** What an approval is, and what it is not. */
export const APPROVAL_NOTE = "Approved means we checked this creator's application and held a call. It is not an endorsement of any token they post about.";

// --- canonical signed messages -------------------------------------------------------
// Each binds the SUBJECT and the DECISION, so a captured blob can only ever do the one
// thing it was signed for.

/** Handle exactly as it is stored AND signed. One function, both sides: if the client
 *  signed the raw input and the server stored a trimmed one, every apply would 403. */
export const normHandle = (v: unknown): string => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, 40);
/** Same reason: the budget rides in the signed bytes, so both sides must clamp identically. */
export const MAX_BUDGET_USD = 100_000_000;
export const normBudget = (v: unknown): number => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_BUDGET_USD) : 0;
};

export function kolApplyMessage(wallet: string, handle: string, payout: string): string {
  return `0xvault.fun kol application\nwallet: ${getAddress(wallet)}\nhandle: ${handle}\npayout: ${getAddress(payout)}`;
}

/** `detail` binds the slot on a schedule, so a replay cannot move the call. */
export function kolReviewMessage(action: KolReviewAction, id: string, detail = ""): string {
  return `0xvault.fun kol review\nid: ${id}\naction: ${action}\ndetail: ${detail}`;
}

export function campaignCreateMessage(project: string, token: string, budgetUsd: number, endAt: number): string {
  return `0xvault.fun campaign\nproject: ${getAddress(project)}\ntoken: ${getAddress(token)}\nbudgetUsd: ${budgetUsd}\nendAt: ${endAt}`;
}

export function campaignActionMessage(action: CampaignAction, id: string, detail = ""): string {
  return `0xvault.fun campaign ${action}\nid: ${id}\ndetail: ${detail}`;
}

// --- transport -----------------------------------------------------------------------

async function req(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(withBase(path), { cache: "no-store", ...init });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j?.error) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j;
}
const post = (body: any) =>
  req("/api/kol", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Approved KOLs + campaigns for one chain. */
export async function loadKolBrowse(chain: string): Promise<KolBrowse> {
  const j = await req(`/api/kol?action=browse&chain=${encodeURIComponent(chain)}`);
  return { owner: String(j.owner ?? ""), kols: j.kols ?? [], campaigns: j.campaigns ?? [] };
}

/** Every application + campaign, for the reviewer. */
export async function loadKolConsole(): Promise<KolConsole> {
  const j = await req("/api/kol?action=console");
  return { owner: String(j.owner ?? ""), applications: j.applications ?? [], campaigns: j.campaigns ?? [] };
}

/** One wallet's own application + the campaigns it is a party to. */
export async function loadKolMine(wallet: string): Promise<KolMine> {
  const j = await req(`/api/kol?action=mine&wallet=${encodeURIComponent(wallet)}`);
  return { owner: String(j.owner ?? ""), application: j.application ?? null, campaigns: j.campaigns ?? [] };
}

export interface ApplyInput {
  wallet: string;
  handle: string;
  profileUrl: string;
  reach: number;
  past: string;
  rateUsd: number;
  payout: string;
  chain: string;
}

export const submitKolApplication = (input: ApplyInput, signature: string): Promise<KolView> =>
  post({ action: "apply", ...input, signature }).then((j) => j.application as KolView);

export const submitKolReview = (input: {
  id: string;
  review: KolReviewAction;
  owner: string;
  signature: string;
  chain?: string;
  slotAt?: number;
  url?: string;
  note?: string;
}): Promise<KolView> => post({ action: "review", ...input }).then((j) => j.application as KolView);

export interface CampaignInput {
  chain: string;
  project: string;
  token: string;
  symbol: string;
  kols: string[];
  budgetUsd: number;
  deliverables: string;
  startAt: number;
  endAt: number;
}

export const createCampaign = (input: CampaignInput, signature: string): Promise<CampaignView> =>
  post({ action: "campaign.create", ...input, signature }).then((j) => j.campaign as CampaignView);

export const campaignAct = (input: {
  id: string;
  act: CampaignAction;
  signer: string;
  signature: string;
  chain?: string;
  detail?: string;
}): Promise<CampaignView> => post({ action: "campaign.act", ...input }).then((j) => j.campaign as CampaignView);
