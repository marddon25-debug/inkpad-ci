import "server-only";
import crypto from "node:crypto";
import { getAddress } from "viem";
import { kvLoad, kvMutate } from "./kv";
import { PLATFORM_OWNER, verifySignature } from "./verify";
import { badgeStateOf } from "./badges";
import {
  kolApplyMessage,
  kolReviewMessage,
  campaignCreateMessage,
  campaignActionMessage,
  normHandle,
  normBudget,
  type KolApplication,
  type KolReviewAction,
  type KolStats,
  type KolStatus,
  type KolView,
  type Campaign,
  type CampaignAction,
  type CampaignStatus,
  type CampaignView,
} from "../client/kol";

// Server half of the KOL desk. Off-chain by design: no funds are held here, and the store
// says so - a campaign records a funding PROOF (a tx hash the reviewer opens), never an
// escrow balance. Claiming custody we do not have would be the dishonest version.
//
// THE REVIEW GATE IS THE POINT. The transition table below is the whole feature: an
// application cannot reach "approved" from "pending", because approval means we spoke to
// the person. Scheduling a call is not holding one, so `call.at` and `call.heldAt` are two
// different fields and only the second one opens the approve path.
//
// BADGES ARE NOT DUPLICATED HERE. KYC/Vetted live in lib/server/badges.ts and are granted
// by their own owner signature in the badge console. This module only READS badgeStateOf()
// so a KOL card can show what its holder already has.

export type { KolApplication, KolView, Campaign, CampaignView };

const KEY = "kol";
const MAX_APPS = 2000;
const MAX_CAMPAIGNS = 2000;
const MAX_KOLS_PER_CAMPAIGN = 8;
const YEAR = 365 * 24 * 3600;

type Store = { apps: Record<string, KolApplication>; campaigns: Record<string, Campaign> };
const empty = (): Store => ({ apps: {}, campaigns: {} });
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const isTx = (h: unknown): h is string => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
const now = () => Math.floor(Date.now() / 1000);
const text = (v: unknown, n: number) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);
const num = (v: unknown, max: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0;
};
/** https only, bounded - the profile link is opened by a human reviewer. */
const httpsUrl = (v: unknown, n = 200) => {
  const s = String(v ?? "").trim().slice(0, n);
  return /^https:\/\/[^\s<>"]{3,}$/i.test(s) ? s : "";
};

const ownerCheck = (signer: unknown) => {
  if (!isAddr(signer) || signer.toLowerCase() !== PLATFORM_OWNER.toLowerCase()) throw bad("not the platform owner", 403);
};

// --- views ---------------------------------------------------------------------------

/**
 * DELIVERY, not price.
 *
 * The obvious "performance" number for a KOL is what the token did after they posted.
 * We refuse to compute it: ranking creators by price action pays them to pump, and the
 * people who lose that trade are the buyers this platform is asking to trust the badge.
 * What a project actually buys is deliverables, so that is what we count.
 */
function statsFor(campaigns: Campaign[], wallet: string): KolStats {
  const lc = wallet.toLowerCase();
  let total = 0;
  let delivered = 0;
  for (const c of campaigns) {
    if (c.status !== "live" && c.status !== "ended") continue;
    if (!c.kols.some((k) => k.toLowerCase() === lc)) continue;
    total++;
    if (c.deliveredAt) delivered++;
  }
  return { campaigns: total, delivered };
}

/** A live campaign past its end date reads as ended without a write. */
const phaseOf = (c: Campaign): CampaignStatus => (c.status === "live" && c.endAt < now() ? "ended" : c.status);

function campaignView(c: Campaign, apps: KolApplication[]): CampaignView {
  const byWallet = new Map(apps.map((a) => [a.wallet.toLowerCase(), a.handle]));
  return { ...c, phase: phaseOf(c), kolHandles: c.kols.map((w) => ({ wallet: w, handle: byWallet.get(w.toLowerCase()) ?? "" })) };
}

async function kolViews(apps: KolApplication[], campaigns: Campaign[]): Promise<KolView[]> {
  // badgeStateOf reads two cached blobs (kvLoad has a TTL cache + single flight), so this
  // fan-out is a handful of reads, not one round trip per row.
  const states = await Promise.all(apps.map((a) => badgeStateOf(a.wallet)));
  return apps.map((a, i) => ({ ...a, badges: states[i], stats: statsFor(campaigns, a.wallet) }));
}

// --- reads ---------------------------------------------------------------------------

/** Public directory: approved KOLs + the campaigns worth showing, for one chain. */
export async function browse(chain: string): Promise<{ kols: KolView[]; campaigns: CampaignView[] }> {
  const s = await load();
  const apps = Object.values(s.apps);
  const campaigns = Object.values(s.campaigns);
  const mine = campaigns.filter((c) => c.chain === chain && (c.status === "live" || c.status === "ended"));
  const approved = apps.filter((a) => a.status === "approved");
  const kols = await kolViews(approved, campaigns);
  // Ranked by DELIVERY (see statsFor), never by what the tokens did.
  kols.sort((a, b) => b.stats.delivered - a.stats.delivered || b.stats.campaigns - a.stats.campaigns || a.createdAt - b.createdAt);
  const rows = mine
    .sort((a, b) => (b.liveAt ?? b.createdAt) - (a.liveAt ?? a.createdAt))
    .slice(0, 100)
    .map((c) => campaignView(c, apps));
  return { kols, campaigns: rows };
}

/** Every application + campaign, for the reviewer. Public read, like the badge audit. */
export async function reviewConsole(): Promise<{ applications: KolView[]; campaigns: CampaignView[] }> {
  const s = await load();
  const apps = Object.values(s.apps);
  const campaigns = Object.values(s.campaigns);
  const order: Record<KolStatus, number> = { pending: 0, "call-scheduled": 1, approved: 2, rejected: 3 };
  const sorted = apps.sort((a, b) => order[a.status] - order[b.status] || b.createdAt - a.createdAt).slice(0, 300);
  return {
    applications: await kolViews(sorted, campaigns),
    campaigns: campaigns.sort((a, b) => b.createdAt - a.createdAt).slice(0, 300).map((c) => campaignView(c, apps)),
  };
}

/** One wallet's own application + every campaign it is a party to (project or KOL). */
export async function mine(wallet: string): Promise<{ application: KolView | null; campaigns: CampaignView[] }> {
  if (!isAddr(wallet)) return { application: null, campaigns: [] };
  const lc = wallet.toLowerCase();
  const s = await load();
  const apps = Object.values(s.apps);
  const campaigns = Object.values(s.campaigns);
  const own = apps.find((a) => a.wallet.toLowerCase() === lc) ?? null;
  const rows = campaigns
    .filter((c) => c.project.toLowerCase() === lc || c.kols.some((k) => k.toLowerCase() === lc))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 100)
    .map((c) => campaignView(c, apps));
  return { application: own ? (await kolViews([own], campaigns))[0] : null, campaigns: rows };
}

/** One wallet's application if it is APPROVED on the desk, else null. The KOL supply deals
 *  (lib/server/kolSupply.ts) take offers only from these, paid to the payout on file. */
export async function approvedKol(wallet: string): Promise<KolApplication | null> {
  if (!isAddr(wallet)) return null;
  const lc = wallet.toLowerCase();
  return Object.values((await load()).apps).find((a) => a.status === "approved" && a.wallet.toLowerCase() === lc) ?? null;
}

// --- applications --------------------------------------------------------------------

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

/**
 * Apply. Signed by the applicant wallet, so nobody can file an application in someone
 * else's name - a KOL's handle is their livelihood.
 *
 * We collect a handle, a link a reviewer can open, self-reported reach, past work, a rate
 * and a payout address. Nothing else: no email, no phone, no legal name. Identity checks
 * are the KYC badge's job and live in their own module.
 */
export async function applyAsKol(input: ApplyInput, signature: `0x${string}`): Promise<KolView> {
  if (!isAddr(input.wallet)) throw bad("bad wallet");
  if (!isAddr(input.payout)) throw bad("payout must be a 0x address");
  const wallet = getAddress(input.wallet);
  const payout = getAddress(input.payout);
  const handle = normHandle(input.handle);
  const profileUrl = httpsUrl(input.profileUrl);
  if (!handle) throw bad("handle required");
  if (!profileUrl) throw bad("a public https profile link is required");

  const chain = text(input.chain, 40);
  const ok = await verifySignature(wallet, kolApplyMessage(wallet, handle, payout), signature, chain);
  if (!ok) throw bad("signature must be from the applicant wallet", 403);

  const fields = { reach: num(input.reach, 1_000_000_000), past: text(input.past, 600), rateUsd: num(input.rateUsd, 10_000_000) };
  const newId = crypto.randomUUID(); // minted once: a CAS replay must not create a second row

  const app = await kvMutate<Store, KolApplication>(KEY, empty, (s) => {
    const existing = Object.values(s.apps).find((a) => a.wallet.toLowerCase() === wallet.toLowerCase());
    // An approved KOL editing their rate must not silently drop back into the queue, and a
    // re-application must not wipe the review trail. Rejected wallets may apply again.
    if (existing && (existing.status === "approved" || existing.status === "call-scheduled")) {
      const e = s.apps[existing.id];
      Object.assign(e, { handle, profileUrl, payout, ...fields });
      return { next: s, result: e };
    }
    if (!existing && Object.keys(s.apps).length >= MAX_APPS) {
      const victim = Object.values(s.apps).filter((a) => a.status === "rejected").sort((x, y) => x.createdAt - y.createdAt)[0];
      if (!victim) throw bad("the KOL queue is full - try again later", 507);
      delete s.apps[victim.id];
    }
    const e: KolApplication = {
      id: existing?.id ?? newId,
      wallet,
      handle,
      profileUrl,
      ...fields,
      payout,
      chain,
      status: "pending",
      createdAt: existing?.createdAt ?? now(),
    };
    s.apps[e.id] = e;
    return { next: s, result: e };
  });
  return (await kolViews([app], Object.values((await load()).campaigns)))[0];
}

/**
 * The transition table, as code. ONE copy: it runs as a cheap pre-check before we spend a
 * signature verification, and again inside the atomic write against the fresh snapshot -
 * the second call is the authoritative one, the first only refuses impossible work early
 * (and makes the gate observable with curl, since every field it reads is public anyway).
 */
function assertReview(cur: KolApplication, action: KolReviewAction): void {
  switch (action) {
    case "schedule":
      if (cur.status !== "pending" && cur.status !== "call-scheduled") throw bad(`cannot schedule from ${cur.status}`, 409);
      return;
    case "call-held":
      if (cur.status !== "call-scheduled" || !cur.call) throw bad("schedule a call first", 409);
      if (cur.call.heldAt) throw bad("this call is already marked held", 409);
      return;
    case "approve":
      // THE gate. There is no pending -> approved edge, by construction.
      if (cur.status !== "call-scheduled") throw bad("approval needs a scheduled call", 409);
      if (!cur.call?.heldAt) throw bad("approval needs a completed call", 409);
      return;
    case "reject":
      if (cur.status === "rejected") throw bad("already rejected", 409);
      return;
    default:
      throw bad("unknown review action");
  }
}

/**
 * The gate. Every transition, in one table:
 *
 *   pending        --schedule--> call-scheduled
 *   call-scheduled --schedule--> call-scheduled   (re-book; a held call stays held)
 *   call-scheduled --call-held-> call-scheduled   (records that the call HAPPENED)
 *   call-scheduled --approve---> approved         ONLY with call.heldAt set
 *   any            --reject----> rejected         (also removes an approved KOL)
 *
 * There is deliberately no pending -> approved edge. Owner-signed, and the signed message
 * binds the id, the action and (for a schedule) the slot, so no blob can be replayed into
 * a different decision.
 */
export async function reviewApplication(input: {
  id: string;
  action: KolReviewAction;
  signer: string;
  signature: `0x${string}`;
  slotAt?: number;
  url?: string;
  note?: string;
  chain?: string | null;
}): Promise<KolView> {
  const id = text(input.id, 64);
  const known = (await load()).apps[id];
  if (!known) throw bad("application not found", 404);
  // Refuse an impossible transition before doing any crypto. Re-checked under the CAS below.
  assertReview(known, input.action);
  ownerCheck(input.signer);

  const slotAt = Math.floor(Number(input.slotAt) || 0);
  if (input.action === "schedule") {
    if (!(slotAt > 0)) throw bad("pick a call slot");
    if (slotAt > now() + YEAR) throw bad("call slot is too far out");
  }
  // The slot rides IN the signed bytes, so a captured schedule cannot move the call.
  const detail = input.action === "schedule" ? String(slotAt) : "";
  const ok = await verifySignature(PLATFORM_OWNER, kolReviewMessage(input.action, id, detail), input.signature, input.chain);
  if (!ok) throw bad("signature is not from the platform owner", 403);

  const url = httpsUrl(input.url);
  const note = text(input.note, 200) || undefined;
  const at = now();

  const app = await kvMutate<Store, KolApplication | null>(KEY, empty, (s) => {
    const cur = s.apps[id];
    // Re-check against the CURRENT record: an id recycled while we verified must not
    // inherit this decision.
    if (!cur || cur.wallet !== known.wallet) return { result: null };
    // Authoritative: the record may have moved between the pre-check and this snapshot.
    assertReview(cur, input.action);
    switch (input.action) {
      case "schedule":
        // A re-book keeps heldAt: a call that happened, happened.
        cur.call = { at: slotAt, url: url || cur.call?.url, setAt: at, heldAt: cur.call?.heldAt };
        cur.status = "call-scheduled";
        break;
      case "call-held":
        cur.call!.heldAt = at;
        break;
      case "approve":
        cur.status = "approved";
        cur.decidedAt = at;
        cur.decidedBy = PLATFORM_OWNER;
        break;
      case "reject":
        cur.status = "rejected";
        cur.decidedAt = at;
        cur.decidedBy = PLATFORM_OWNER;
        break;
    }
    if (note) cur.note = note;
    return { next: s, result: cur };
  });
  if (!app) throw bad("application not found", 404);
  return (await kolViews([app], Object.values((await load()).campaigns)))[0];
}

// --- campaigns -----------------------------------------------------------------------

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

/** Create a campaign. Signed by the project wallet; only APPROVED KOLs can be attached. */
export async function createCampaign(input: CampaignInput, signature: `0x${string}`): Promise<CampaignView> {
  if (!isAddr(input.project)) throw bad("bad project wallet");
  if (!isAddr(input.token)) throw bad("bad token address");
  const project = getAddress(input.project);
  const token = getAddress(input.token);
  const symbol = text(input.symbol, 32).toUpperCase();
  const deliverables = text(input.deliverables, 600);
  const budgetUsd = normBudget(input.budgetUsd);
  const startAt = Math.floor(Number(input.startAt) || 0);
  const endAt = Math.floor(Number(input.endAt) || 0);
  if (!symbol) throw bad("token symbol required");
  if (!deliverables) throw bad("say what the creators are being paid to deliver");
  if (!(budgetUsd > 0)) throw bad("budget must be above zero");
  if (!(startAt > 0) || !(endAt > startAt)) throw bad("the campaign window must end after it starts");
  if (endAt > now() + YEAR) throw bad("the campaign window is too long");

  const list = Array.isArray(input.kols) ? input.kols.filter(isAddr).map(getAddress) : [];
  const kols = [...new Set(list)].slice(0, MAX_KOLS_PER_CAMPAIGN);
  if (!kols.length) throw bad("pick at least one approved creator");

  const chain = text(input.chain, 40);
  const ok = await verifySignature(project, campaignCreateMessage(project, token, budgetUsd, endAt), signature, chain);
  if (!ok) throw bad("signature must be from the project wallet", 403);

  const newId = crypto.randomUUID();
  const c = await kvMutate<Store, Campaign>(KEY, empty, (s) => {
    const approved = new Set(
      Object.values(s.apps).filter((a) => a.status === "approved").map((a) => a.wallet.toLowerCase()),
    );
    const missing = kols.filter((k) => !approved.has(k.toLowerCase()));
    if (missing.length) throw bad("every creator on a campaign must be approved first", 409);
    if (Object.keys(s.campaigns).length >= MAX_CAMPAIGNS) {
      const victim = Object.values(s.campaigns)
        .filter((x) => x.status === "cancelled" || x.status === "ended")
        .sort((x, y) => x.createdAt - y.createdAt)[0];
      if (!victim) throw bad("the campaign board is full - try again later", 507);
      delete s.campaigns[victim.id];
    }
    const e: Campaign = {
      id: newId,
      chain,
      token,
      symbol,
      project,
      kols,
      budgetUsd,
      deliverables,
      startAt,
      endAt,
      status: "draft",
      createdAt: now(),
    };
    s.campaigns[e.id] = e;
    return { next: s, result: e };
  });
  return campaignView(c, Object.values((await load()).apps));
}

/** Campaign transition table, same two-pass discipline as assertReview. */
function assertCampaign(cur: Campaign, action: CampaignAction): void {
  if (cur.status === "cancelled") throw bad("this campaign was cancelled", 409);
  switch (action) {
    case "fund":
      if (cur.status !== "draft" && cur.status !== "funded") throw bad(`cannot record funding from ${cur.status}`, 409);
      return;
    case "golive":
      // The funding gate. Enforced here, not merely hidden behind a disabled button.
      if (cur.status !== "funded" || !cur.fundingTx) throw bad("a campaign needs committed funding before it goes live", 409);
      return;
    case "delivered":
      if (cur.status !== "live") throw bad("only a live campaign can be marked delivered", 409);
      return;
    case "cancel":
      if (cur.status === "ended") throw bad("this campaign already ended", 409);
      return;
    default:
      throw bad("unknown campaign action");
  }
}

/**
 * Campaign transitions:
 *
 *   draft  --fund------> funded   (project records a funding tx hash)
 *   funded --golive----> live     (PLATFORM OWNER, and only with a funding proof present)
 *   live   --delivered-> ended    (project confirms the deliverables landed)
 *   any    --cancel----> cancelled(project or owner)
 *
 * "Funded" means a tx hash was supplied and a reviewer opened it. The platform holds NO
 * money for a campaign, and nothing here should ever read as escrow.
 */
export async function campaignAct(input: {
  id: string;
  action: CampaignAction;
  signer: string;
  signature: `0x${string}`;
  detail?: string;
  chain?: string | null;
}): Promise<CampaignView> {
  const id = text(input.id, 64);
  const known = (await load()).campaigns[id];
  if (!known) throw bad("campaign not found", 404);
  assertCampaign(known, input.action); // cheap pre-check; re-checked under the CAS below
  if (!isAddr(input.signer)) throw bad("bad signer");

  const isOwnerAction = input.action === "golive";
  const isOwner = input.signer.toLowerCase() === PLATFORM_OWNER.toLowerCase();
  const isProject = input.signer.toLowerCase() === known.project.toLowerCase();
  if (isOwnerAction && !isOwner) throw bad("only the platform can put a campaign live", 403);
  // Cancel is open to either party; everything else is the project's own campaign.
  if (!isOwnerAction && !isProject && !(input.action === "cancel" && isOwner)) throw bad("not your campaign", 403);

  const detail = input.action === "fund" ? String(input.detail ?? "") : "";
  if (input.action === "fund" && !isTx(detail)) throw bad("funding proof must be a 0x transaction hash");

  const signer = getAddress(input.signer);
  const ok = await verifySignature(signer, campaignActionMessage(input.action, id, detail), input.signature, input.chain);
  if (!ok) throw bad("signature does not match the signer", 403);

  const at = now();
  const c = await kvMutate<Store, Campaign | null>(KEY, empty, (s) => {
    const cur = s.campaigns[id];
    if (!cur || cur.project !== known.project) return { result: null };
    assertCampaign(cur, input.action); // authoritative
    switch (input.action) {
      case "fund":
        cur.fundingTx = detail;
        cur.fundedAt = at;
        cur.status = "funded";
        break;
      case "golive": {
        const approved = new Set(
          Object.values(s.apps).filter((a) => a.status === "approved").map((a) => a.wallet.toLowerCase()),
        );
        // Re-checked at go-live: an approval revoked since creation must stop the campaign.
        if (cur.kols.some((k) => !approved.has(k.toLowerCase()))) throw bad("a creator on this campaign is no longer approved", 409);
        cur.status = "live";
        cur.liveAt = at;
        cur.liveBy = PLATFORM_OWNER;
        break;
      }
      case "delivered":
        cur.deliveredAt = at;
        cur.status = "ended";
        break;
      case "cancel":
        cur.status = "cancelled";
        cur.cancelledAt = at;
        break;
    }
    return { next: s, result: cur };
  });
  if (!c) throw bad("campaign not found", 404);
  return campaignView(c, Object.values((await load()).apps));
}
