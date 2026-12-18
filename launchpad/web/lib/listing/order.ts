// "GET LISTED" ORDERS - the pure half (no I/O, no path aliases), shared by the server
// (lib/server/listing/*), the client panel and scripts/listing.test.mjs.
//
// The flow: the token's creator picks the operations (each site application we prepare and send or
// hand over, each paid add-on we buy) and pays 20 USDC per agent task (LISTING_OP_FEE_USD) to the
// platform fee wallet, plus each add-on's own site price. The server reads the payment off the chain
// (sender, recipient, asset and amount come from the receipt, never from the request) and only then
// opens an order. Sites that list automatically from on-chain activity cost nothing: we track them.
// The creator reviews the exact package before paying, and the payment confirms that package.
//
// What a fee buys is the WORK (data gathering, a complete package per site, the submissions we may
// make, status tracking). It never buys a listing: every site decides alone.

import type { SiteId } from "./sites";

/** One agent task: one site application prepared and sent / handed over, or one add-on bought. */
export const OP_FEE_USD_DEFAULT = 20;

/** LISTING_OP_FEE_USD: dollars per operation (5..1000); anything else is the default. */
export function opFeeUsd(raw: string | undefined | null): number {
  const n = Number(String(raw ?? "").trim());
  return Number.isFinite(n) && n >= 5 && n <= 1000 ? Math.round(n * 100) / 100 : OP_FEE_USD_DEFAULT;
}

/** Our fee on an add-on: one operation, whatever the site's price. */
export function addonMarginUsd(_costUsd: number, opFee = OP_FEE_USD_DEFAULT): number {
  return opFee;
}
/** Site price + one operation fee, to the cent. */
export function addonPriceUsd(costUsd: number, opFee = OP_FEE_USD_DEFAULT): number {
  return Math.round((costUsd + opFee) * 100) / 100;
}

/** The applications part of an order: one operation fee per picked site. */
export function applicationsUsd(sites: number, opFee = OP_FEE_USD_DEFAULT): number {
  return Math.round(sites * opFee * 100) / 100;
}

export interface AddonQuote { id: string; site: SiteId; label: string; costUsd: number; marginUsd: number; priceUsd: number }

/** UniPad referrals: the referrer the creator is bound to (lib/server/referrals.ts, first touch)
 *  earns this share of UNIPAD'S OWN TAKE on an order: the operation fees (applications + add-ons). Never
 *  of the sites' prices, which go to the sites. Same 20% as trade and bridge referrals. */
export const LISTING_REFERRAL_BPS = 2000;
export function referralShareUsd(baseUsd: number, addons: { marginUsd: number }[]): number {
  const ours = baseUsd + addons.reduce((s, a) => s + a.marginUsd, 0);
  return Math.floor(ours * LISTING_REFERRAL_BPS) / 10_000;
}

/** The order total: the applications' fees plus each add-on's price (site price + operation fee). */
export function orderTotalUsd(baseUsd: number, addons: AddonQuote[]): number {
  return Math.round((baseUsd + addons.reduce((s, a) => s + a.priceUsd, 0)) * 100) / 100;
}

// ─── states ─────────────────────────────────────────────────────────────────────────────────

/**
 * Per-site state. "needs_creator" = the site only takes a submission from the team itself (or
 * behind a CAPTCHA / login we must not drive), so the package and steps are handed over.
 * "failed_ours" = it failed because of something WE did wrong: that is what triggers a refund.
 */
export type SiteState =
  | "pending" // not looked at yet
  | "auto" // the site lists automatically from on-chain activity; we only check
  | "ready" // package complete, waiting for the creator's confirmation
  | "needs_creator" // ready-to-send package + steps handed to the creator
  | "submitted" // sent (by us, or the creator told us they sent it)
  | "listed" // seen live on the site
  | "rejected" // the site said no on the merits (not refundable)
  | "not_eligible" // the token does not meet the site's published minimums (yet)
  | "unsupported" // the site does not cover this chain
  | "failed_ours"; // our mistake: refundable

export const TERMINAL_STATES: ReadonlySet<SiteState> = new Set(["listed", "rejected", "unsupported", "failed_ours"]);

export type OrderStatus =
  | "paid" // payment verified, data gathered, waiting for the creator's details + confirmation
  | "confirmed" // creator signed the package: the queue works it
  | "tracking" // every submission made or handed over; the queue checks for listings
  | "done" // every site terminal, or tracking ran out
  | "refund_due"
  | "refunded";

/** Which transitions an operator (the platform owner) may make by hand on a site. */
export function canSetSiteState(from: SiteState, to: SiteState): boolean {
  if (from === to) return false;
  if (from === "listed" && to !== "failed_ours") return false; // a live listing only flips on our error
  if (to === "pending" || to === "auto") return false;
  return true;
}

// ─── refunds ────────────────────────────────────────────────────────────────────────────────

/** How long we have to deliver the complete package after the creator confirms. */
export const DELIVERY_SLA_SEC = 72 * 3600;

export interface RefundInput {
  /** The applications' fees (one operation fee per picked site). */
  baseUsd: number;
  addons: (AddonQuote & { purchased: boolean })[];
  /** The order's sites with their state. */
  sites: { site: SiteId; state: SiteState; /** an application the creator paid an operation fee for */ applied: boolean }[];
  confirmedAt?: number;
  deliveredAt?: number;
  nowSec: number;
}

/**
 * The refund rules, in code so the UI states exactly what the server will honour:
 *  - an add-on we did not buy is refunded in full (its whole price, margin included);
 *  - every application fee is refunded if we do not deliver the packages within 72 h of the
 *    creator's confirmation, or if EVERY application failed for our reasons;
 *  - an application that failed for our reasons: its own operation fee;
 *  - a site's own decision (rejected, not eligible, no chain support) is never refunded:
 *    no one can buy approval, and we say so before payment.
 */
export function refundDueUsd(r: RefundInput): { usd: number; reasons: string[] } {
  const reasons: string[] = [];
  let usd = 0;
  for (const a of r.addons) {
    if (!a.purchased) {
      usd += a.priceUsd;
      reasons.push(`${a.label}: not bought, refunded in full`);
    }
  }
  const late = r.confirmedAt !== undefined && r.deliveredAt === undefined && r.nowSec - r.confirmedAt > DELIVERY_SLA_SEC;
  const free = r.sites.filter((s) => s.applied && s.state !== "unsupported");
  const ours = free.filter((s) => s.state === "failed_ours");
  if (late) {
    usd += r.baseUsd;
    reasons.push("Packages not delivered within 72 hours of your confirmation: application fees refunded");
  } else if (free.length > 0 && ours.length === free.length) {
    usd += r.baseUsd;
    reasons.push("Every application failed for our reasons: application fees refunded");
  } else if (ours.length > 0) {
    const share = Math.floor((r.baseUsd / free.length) * 100) / 100;
    usd += share * ours.length;
    reasons.push(`${ours.length} application(s) failed for our reasons: $${share.toFixed(2)} each`);
  }
  return { usd: Math.round(usd * 100) / 100, reasons };
}

// ─── the creator's confirmation ─────────────────────────────────────────────────────────────

/** The message the creator signs. It binds the order AND the package digest, so a signature
 *  cannot approve a package that was edited after it was shown. */
export function confirmMessage(orderId: string, packageDigest: string): string {
  return `UniPad listing confirmation\norder: ${orderId}\npackage: ${packageDigest}\nI confirm these details are accurate and I authorise UniPad to submit them on my behalf.`;
}

/** Owner messages: bind the action and its arguments. */
export function ownerSiteMessage(orderId: string, site: string, state: string, note: string): string {
  return `UniPad listing review\norder: ${orderId}\nsite: ${site}\nstate: ${state}\nnote: ${note}`;
}
export function ownerListMessage(issuedAt: number): string {
  return `UniPad listing orders\nissued: ${issuedAt}`;
}
export const OWNER_LIST_TTL_SEC = 600;
export const ownerListFresh = (issuedAt: number, nowSec: number) =>
  Number.isFinite(issuedAt) && issuedAt <= nowSec + 60 && nowSec - issuedAt <= OWNER_LIST_TTL_SEC;
