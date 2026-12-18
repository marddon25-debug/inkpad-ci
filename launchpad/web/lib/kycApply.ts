// KYC APPLICATIONS for a token - the pure half (no I/O, no path aliases), shared by the server
// (lib/server/kycApplications.ts), the client panel and scripts/kyc-apply.test.mjs.
//
// The flow: the token's creator fills the form and pays a fixed fee (default $299, KYC_FEE_USD) in
// USDC or the chain's native coin to the platform fee wallet. The server reads the payment off the
// chain - sender, recipient, asset and amount all come from the receipt, never from the request -
// and only then stores the application. The platform owner reviews it on /dev/admin with a signed
// approve/reject. A verified payment opens an APPLICATION; it never buys the badge.

export const KYC_FEE_USD_DEFAULT = 299;
/** Accept a payment within this band of the fee: prices move between the quote and the send. */
export const KYC_TOLERANCE_BPS = 300; // 3%
/** A payment older than this is not accepted for a new application. */
export const KYC_MAX_AGE_SEC = 72 * 3600;
/** A signed owner listing request is good for this long. */
export const KYC_LIST_TTL_SEC = 600;

/** KYC_FEE_USD: a positive number of dollars (10..100000); anything else is the default. */
export function kycFeeUsd(raw: string | undefined | null): number {
  const n = Number(String(raw ?? "").trim());
  return Number.isFinite(n) && n >= 10 && n <= 100_000 ? Math.round(n * 100) / 100 : KYC_FEE_USD_DEFAULT;
}

/** Symmetric band: an overpayment is a refund conversation, not a bigger application. */
export function withinFee(usdPaid: number, feeUsd: number, toleranceBps = KYC_TOLERANCE_BPS): boolean {
  const band = feeUsd * (toleranceBps / 10_000);
  return Number.isFinite(usdPaid) && usdPaid >= feeUsd - band && usdPaid <= feeUsd + band;
}

/** What to send for the fee at `unitUsd` per unit, as a decimal string with `dp` places. */
export function feeAmount(feeUsd: number, unitUsd: number, dp = 6): string {
  if (!(unitUsd > 0)) throw new Error("no price for that asset");
  return (feeUsd / unitUsd).toFixed(dp);
}

// ─── the application form ───────────────────────────────────────────────────────────────────

export interface KycFields {
  projectName: string;
  /** Telegram handle / t.me link, or an email address. */
  contact: string;
  /** Team members' public profiles (X, LinkedIn, GitHub...). */
  teamLinks: string[];
  /** Where the team's documents are (a shared folder / data-room link). Private: owner-only. */
  docsLink: string;
}

const httpsUrl = (s: string): boolean => {
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !!u.hostname && !u.username && !u.password && s.length <= 300;
  } catch {
    return false;
  }
};
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const TG = /^@?[a-z][a-z0-9_]{4,31}$/i;

/** Validate and normalise the form. Throws an Error naming the first bad field. */
export function cleanFields(input: unknown): KycFields {
  const o = (input ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const projectName = str(o.projectName).replace(/\s+/g, " ");
  if (projectName.length < 2 || projectName.length > 80) throw new Error("Project name: 2 to 80 characters.");
  const contact = str(o.contact);
  const tgLink = /^https:\/\/t\.me\/[a-z][a-z0-9_]{4,31}\/?$/i.test(contact);
  if (!(EMAIL.test(contact) || TG.test(contact) || tgLink) || contact.length > 120) throw new Error("Contact: a Telegram handle (@name or t.me link) or an email address.");
  const rawLinks = Array.isArray(o.teamLinks) ? o.teamLinks : str(o.teamLinks).split(/[\s,]+/);
  const teamLinks = [...new Set(rawLinks.map(str).filter(Boolean))];
  if (teamLinks.length < 1 || teamLinks.length > 10) throw new Error("Team: 1 to 10 profile links.");
  for (const l of teamLinks) if (!httpsUrl(l)) throw new Error(`Team link is not an https URL: ${l.slice(0, 60)}`);
  const docsLink = str(o.docsLink);
  if (!httpsUrl(docsLink)) throw new Error("Documents: an https link to where your documents are shared.");
  return { projectName, contact: contact.replace(/^https:\/\/t\.me\//i, "@").replace(/\/$/, ""), teamLinks, docsLink };
}

// ─── payments ───────────────────────────────────────────────────────────────────────────────

export type PayAssetKind = "native" | "usdc";

export interface ReadTransfer {
  /** The token contract that emitted it (lowercase/canonical), or "native" for a value transfer. */
  token: string;
  from: string;
  to: string;
  /** Raw amount. */
  value: bigint;
}

export interface PaymentCheck {
  /** Who signed and sent the transaction. */
  sender: string;
  succeeded: boolean;
  /** Block timestamp, unix seconds. */
  time: number;
  transfers: ReadTransfer[];
}

export interface PaymentRule {
  creator: string;
  recipient: string;
  /** "native" or the token contract the fee is paid in. */
  token: string;
  decimals: number;
  unitUsd: number;
  feeUsd: number;
  nowSec: number;
}

/** Lowercase; a 0x hex value with leading zeros stripped (Starknet felts arrive padded or not). */
export function canon(a: string): string {
  const s = String(a ?? "").trim().toLowerCase();
  return /^0x[0-9a-f]+$/.test(s) ? "0x" + (s.slice(2).replace(/^0+/, "") || "0") : s;
}

/**
 * Decide a payment from what the chain says about it. Every check that fails names itself:
 *   - the transaction succeeded;
 *   - it was sent BY the token's creator (anyone else could otherwise claim a stranger's payment);
 *   - it is recent (KYC_MAX_AGE_SEC);
 *   - the fee asset reached the fee wallet, summed over the transaction;
 *   - the amount is the fee, within the band, at the current price.
 */
export function checkPayment(p: PaymentCheck, rule: PaymentRule): { ok: true; amount: number; usd: number } | { ok: false; error: string } {
  if (!p.succeeded) return { ok: false, error: "That transaction failed on-chain." };
  if (canon(p.sender) !== canon(rule.creator)) return { ok: false, error: "The payment must be sent from the token creator's wallet." };
  if (!(p.time > 0) || rule.nowSec - p.time > KYC_MAX_AGE_SEC) return { ok: false, error: "That payment is too old. Send a fresh one." };
  if (p.time - rule.nowSec > 600) return { ok: false, error: "That payment's time is in the future." };
  const want = canon(rule.token);
  let raw = 0n;
  for (const t of p.transfers) {
    if (canon(t.token) !== want || canon(t.to) !== canon(rule.recipient)) continue;
    raw += t.value;
  }
  if (raw === 0n) return { ok: false, error: "That transaction sent nothing to the fee wallet in the fee asset." };
  const amount = Number(raw) / 10 ** rule.decimals;
  const usd = amount * rule.unitUsd;
  if (!withinFee(usd, rule.feeUsd)) return { ok: false, error: `That payment is worth about $${usd.toFixed(2)}; the fee is $${rule.feeUsd}.` };
  return { ok: true, amount, usd };
}

// ─── owner signatures ───────────────────────────────────────────────────────────────────────

export type KycDecision = "approved" | "rejected";

/** What the owner signs to decide an application. Binds the id, the decision AND the reason, so a
 *  captured signature cannot be replayed onto another application or another outcome. */
export function kycReviewMessage(id: string, decision: KycDecision, reason: string): string {
  return `UniPad KYC review\nid: ${id}\ndecision: ${decision}\nreason: ${reason.trim().slice(0, 300)}`;
}

/** What the owner signs to read the (private) application list. Expires after KYC_LIST_TTL_SEC. */
export function kycListMessage(issuedAt: number): string {
  return `UniPad KYC applications\nissued: ${Math.floor(issuedAt)}`;
}

export function listSignatureFresh(issuedAt: number, nowSec: number): boolean {
  return Number.isFinite(issuedAt) && issuedAt <= nowSec + 60 && nowSec - issuedAt <= KYC_LIST_TTL_SEC;
}

// ─── public status ──────────────────────────────────────────────────────────────────────────

export type KycStatus = "none" | "pending" | "approved" | "rejected";

export interface KycPublicStatus {
  status: KycStatus;
  /** The owner's reason, for a rejection (shown to the applicant). */
  reason?: string;
  at?: number;
  /** The badge comes from an earlier verification of the creator, not from an application here. */
  legacy?: boolean;
}
