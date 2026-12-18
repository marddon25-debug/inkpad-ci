// KOL supply deals: a token's creator pays approved KOLs in the token's OWN supply, with the
// platform in the middle (server: lib/server/kolSupply.ts). Pure and isomorphic ON PURPOSE: the
// UI and the API build the signed messages and do the ledger math from the SAME code, and the
// tests import it under plain node.
//
// THE FLOW, and who signs each step:
//   creator  sets a budget: max % of supply per deal + a total cap + the vesting every deal gets
//   KOL      (approved on the desk) offers: handle, terms, a % within the budget
//   DEPLOYER approves that exact deal (the message names the KOL, payout, %, amount, terms, vesting)
//   creator  deposits the supply into escrow (the platform fee wallet - CUSTODIAL, said everywhere)
//   KOL      posts, disclosed as paid promotion, and submits the link (only once escrow covers it)
//   OWNER    verifies the post (it exists, it is disclosed) - or rejects it, freeing the budget
//   OWNER    releases each vesting tranche from escrow; the server checks the transfer on chain
//   creator  asks for unspent escrow back; OWNER sends it and the server checks that on chain too
//
// Nothing moves without the deployer's signature, and nothing is recorded as moved unless the
// chain says it moved. Amounts are raw token units as decimal strings (bigint-safe).

import { getAddress, sha256, stringToBytes } from "viem";

export const KOL_SUPPLY_ON = process.env.NEXT_PUBLIC_KOL_SUPPLY === "1";

/** Bounds. A deal is at most 5% of supply and a budget at most 10%: more than that is not a
 *  marketing spend, it is a second team allocation and should be disclosed as one. */
export const MAX_DEAL_BPS = 500;
export const MAX_CAP_BPS = 1000;
export const MAX_CLIFF_DAYS = 180;
export const MAX_TRANCHES = 6;
export const MAX_TRANCHE_DAYS = 90;
export const MAX_TERMS = 400;
/** Signed creator/KOL requests that are not one-way transitions expire (replay window). */
export const SIG_TTL_SEC = 600;
const DAY = 86_400;

/** EVM tokens, STARKPad launches (Starknet) and UniPad Solana markets. The DEPLOYER signs with
 *  the token's own chain wallet; KOLs and the operator sign with their EVM wallets (the desk). */
export type Family = "evm" | "starknet" | "solana";
export const familyOfChain = (chain: string): Family => (chain === "starknet" ? "starknet" : /^solana(-|$)/.test(chain) ? "solana" : "evm");
const familyOfBudget = (budgetId: string) => familyOfChain(budgetId.slice(0, budgetId.indexOf(":")));

const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function isAddrFor(f: Family, a: unknown): a is string {
  if (typeof a !== "string") return false;
  if (f === "solana") return SOL_RE.test(a);
  if (f === "starknet") return /^0x[0-9a-fA-F]{1,64}$/.test(a) && BigInt(a) > 0n;
  return /^0x[0-9a-fA-F]{40}$/.test(a);
}
/** Comparison key: hex lowercased without leading zeros (Starknet felts come padded or not);
 *  base58 is case-sensitive, so a Solana address is its own key. */
export function addrKey(f: Family, a: string): string {
  if (f === "solana") return String(a ?? "").trim();
  const x = String(a ?? "").trim().toLowerCase();
  return /^0x[0-9a-f]+$/.test(x) ? "0x" + (x.slice(2).replace(/^0+/, "") || "0") : x;
}
export const sameAddr = (f: Family, a: string, b: string) => addrKey(f, a) === addrKey(f, b);
/** As it is shown AND signed: EVM checksummed, Starknet 0x + 64 hex, Solana as is. */
export function showAddr(f: Family, a: string): string {
  if (f === "evm") return getAddress(a);
  if (f === "starknet") return "0x" + BigInt(a).toString(16).padStart(64, "0");
  return a;
}
export function isTxFor(f: Family, h: unknown): h is string {
  if (typeof h !== "string") return false;
  if (f === "solana") return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(h);
  return f === "starknet" ? /^0x[0-9a-fA-F]{1,64}$/.test(h) : /^0x[0-9a-fA-F]{64}$/.test(h);
}
export const txKey = (f: Family, h: string) => (f === "solana" ? h : addrKey(f, h));

export type DealStatus = "offered" | "approved" | "posted" | "verified" | "paid" | "declined" | "withdrawn" | "rejected" | "cancelled";
/** Deployer: approve/decline/cancel. KOL: withdraw/post. Owner: verify/reject/release/cancel. */
export type DealAction = "approve" | "decline" | "withdraw" | "post" | "cancel" | "verify" | "reject" | "release";
export type Party = "deployer" | "kol" | "owner";

export interface Vesting {
  /** Days after verification before the first tranche can be released. */
  cliffDays: number;
  /** Equal tranches (remainder on the last). 1 = everything at the cliff. */
  tranches: number;
  /** Days between tranches. */
  trancheDays: number;
}

export interface LedgerMove {
  txHash: string;
  /** Raw units the chain says moved (for a taxed token: what left/entered escrow). */
  amount: string;
  at: number;
}

export interface RefundEntry {
  id: string;
  amount: string;
  requestedAt: number;
  /** Paid once the owner records a transfer the chain confirms. */
  txHash?: string;
  paidAt?: number;
}

export interface SupplyBudget {
  /** `${chain}:${token lowercase}` - one budget per token. */
  id: string;
  chain: string;
  family: Family;
  token: string;
  symbol: string;
  decimals: number;
  /** Raw total supply, read from chain when the budget was first set. */
  totalSupply: string;
  /** The deployer (the launch's creator, as the chain records it). */
  creator: string;
  /** Where the supply is held. The platform fee wallet: custodial. */
  escrow: string;
  perDealBps: number;
  capBps: number;
  vesting: Vesting;
  open: boolean;
  /** Last accepted creator signature time: a budget update must be newer (no replays). */
  issuedAt: number;
  createdAt: number;
  updatedAt: number;
  deposits: LedgerMove[];
  refunds: RefundEntry[];
}

export interface SupplyDeal {
  id: string;
  budgetId: string;
  kol: string;
  handle: string;
  payout: string;
  bps: number;
  amount: string;
  terms: string;
  vesting: Vesting;
  status: DealStatus;
  offeredAt: number;
  approvedAt?: number;
  /** The deployer's signature over the exact deal, kept for audit. */
  approvalSig?: string;
  post?: { url: string; at: number };
  verifiedAt?: number;
  reason?: string;
  releases: LedgerMove[];
  closedAt?: number;
}

export interface DealView extends SupplyDeal {
  /** Escrow covers the whole unreleased amount (allocated in approval order). */
  secured: boolean;
  tranches: { amount: string; unlockAt: number | null; released?: LedgerMove }[];
}

export interface BudgetView {
  enabled: boolean;
  budget: SupplyBudget | null;
  deals: DealView[];
  ledger: Ledger | null;
}

export interface Ledger {
  capRaw: string;
  /** Approved-and-unreleased + everything ever released: what the cap is measured against. */
  committed: string;
  deposited: string;
  released: string;
  refunded: string;
  /** deposited - released - refunded: what escrow should hold for this token. */
  balance: string;
  /** Unreleased amount of active deals (approved/posted/verified). */
  outstanding: string;
  /** What the creator still needs to deposit to cover every approved deal. */
  shortfall: string;
  /** balance - outstanding - pending refund requests: what the creator can take back now. */
  refundable: string;
}

// ─── the words that travel with every surface ───────────────────────────────────────────────

export const SUPPLY_PROMO = "PAID PROMOTION - KOLs on this list are paid in this token's supply by its creator to post about it.";
export const CUSTODY_NOTE =
  "Custodial: deposited supply sits in the UniPad platform fee wallet until it is released to a KOL or returned to the creator. Every move in and out is checked on chain and listed here.";
export const RULES = [
  "Every call must say it is paid promotion. A post without the disclosure is rejected and not paid.",
  "Nothing is released to a KOL without the deployer's signed approval of that exact deal and a verified post.",
  "Supply vests on the schedule the deployer set: nothing before the cliff.",
  "Unspent supply goes back to the creator wallet on request. Declined, withdrawn, rejected and cancelled deals free their share.",
  "Supply already released to a KOL is not refundable.",
  "We do not buy engagement, and we never rank KOLs by what the token's price did.",
];

// ─── normalisation (both sides clamp identically, or a signature 403s) ──────────────────────

const int = (v: unknown) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : NaN;
};
export const normBps = (v: unknown, max: number): number => {
  const n = int(v);
  return n >= 1 && n <= max ? n : 0;
};
export function normVesting(v: Partial<Vesting> | null | undefined): Vesting {
  const clamp = (x: unknown, lo: number, hi: number, d: number) => {
    const n = int(x);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  const tranches = clamp(v?.tranches, 1, MAX_TRANCHES, 1);
  return {
    cliffDays: clamp(v?.cliffDays, 0, MAX_CLIFF_DAYS, 0),
    tranches,
    trancheDays: tranches > 1 ? clamp(v?.trancheDays, 1, MAX_TRANCHE_DAYS, 7) : 0,
  };
}
export const normTerms = (v: unknown): string => String(v ?? "").replace(/[<>\r]/g, "").replace(/\s+\n/g, "\n").trim().slice(0, MAX_TERMS);
/** A decline/reject/cancel reason, as stored AND signed. */
export const normReason = (v: unknown): string => String(v ?? "").replace(/[<>\r\n]/g, " ").trim().slice(0, 200);
export const normHandleSupply = (v: unknown): string => String(v ?? "").replace(/[<>\s]/g, "").replace(/^@*/, "@").slice(0, 40);
export const budgetIdOf = (chain: string, token: string) => `${chain}:${addrKey(familyOfChain(chain), token)}`;
/** "0.5%" for 50 bps. */
export const pct = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** Raw amount of `bps` of a raw supply (floor). */
export function amountFor(totalSupply: string | bigint, bps: number): bigint {
  return (BigInt(totalSupply) * BigInt(bps)) / 10_000n;
}

/** Equal tranches, remainder on the last; they always sum to the amount. */
export function trancheAmounts(amount: string | bigint, n: number): bigint[] {
  const a = BigInt(amount);
  const k = BigInt(Math.max(1, n));
  const each = a / k;
  const out = Array.from({ length: Number(k) }, () => each);
  out[out.length - 1] += a - each * k;
  return out;
}

/** When tranche `i` (0-based) unlocks, or null before the post is verified. */
export function unlockAt(d: Pick<SupplyDeal, "verifiedAt" | "vesting">, i: number): number | null {
  if (!d.verifiedAt) return null;
  return d.verifiedAt + d.vesting.cliffDays * DAY + i * d.vesting.trancheDays * DAY;
}

// ─── ledger ─────────────────────────────────────────────────────────────────────────────────

const ACTIVE: DealStatus[] = ["approved", "posted", "verified"];
export const isActive = (d: SupplyDeal) => ACTIVE.includes(d.status);
const sum = (xs: { amount: string }[]) => xs.reduce((a, x) => a + BigInt(x.amount), 0n);
export const releasedOf = (d: SupplyDeal) => sum(d.releases);
export const outstandingOf = (d: SupplyDeal) => (isActive(d) ? BigInt(d.amount) - releasedOf(d) : 0n);
const max0 = (x: bigint) => (x > 0n ? x : 0n);

export function ledgerOf(b: SupplyBudget, deals: SupplyDeal[]): Ledger {
  const deposited = sum(b.deposits);
  const released = deals.reduce((a, d) => a + releasedOf(d), 0n);
  const refunded = sum(b.refunds.filter((r) => r.paidAt));
  const pendingRefunds = sum(b.refunds.filter((r) => !r.paidAt));
  const outstanding = deals.reduce((a, d) => a + outstandingOf(d), 0n);
  const balance = deposited - released - refunded;
  return {
    capRaw: amountFor(b.totalSupply, b.capBps).toString(),
    committed: (outstanding + released).toString(),
    deposited: deposited.toString(),
    released: released.toString(),
    refunded: refunded.toString(),
    balance: balance.toString(),
    outstanding: outstanding.toString(),
    shortfall: max0(outstanding + pendingRefunds - balance).toString(),
    refundable: max0(balance - outstanding - pendingRefunds).toString(),
  };
}

/** Which active deals escrow fully covers, allocating the balance in approval order. A KOL is
 *  told to post only once their deal is covered: they never work against an empty promise. */
export function securedIds(b: SupplyBudget, deals: SupplyDeal[]): Set<string> {
  // A requested refund is already promised to the creator: it does not cover deals.
  let left = BigInt(ledgerOf(b, deals).balance) - sum(b.refunds.filter((r) => !r.paidAt));
  const out = new Set<string>();
  for (const d of deals.filter(isActive).sort((x, y) => (x.approvedAt ?? 0) - (y.approvedAt ?? 0))) {
    const need = outstandingOf(d);
    if (left >= need) {
      out.add(d.id);
      left -= need;
    } else left = 0n; // strict order: a later deal never jumps an uncovered earlier one
  }
  return out;
}

export function dealView(b: SupplyBudget, d: SupplyDeal, secured: Set<string>): DealView {
  const parts = trancheAmounts(d.amount, d.vesting.tranches);
  return {
    ...d,
    secured: secured.has(d.id),
    tranches: parts.map((amount, i) => ({ amount: amount.toString(), unlockAt: unlockAt(d, i), released: d.releases[i] })),
  };
}

/** Room left under the cap for one more approval of `amount`. */
export function fitsCap(b: SupplyBudget, deals: SupplyDeal[], amount: bigint): boolean {
  const l = ledgerOf(b, deals);
  return BigInt(l.committed) + amount <= BigInt(l.capRaw);
}

// ─── the transition table ───────────────────────────────────────────────────────────────────

/**
 *   offered  --approve/decline (deployer)--> approved / declined
 *   offered  --withdraw (kol)--------------> withdrawn
 *   approved --post (kol, escrow covers)---> posted
 *   approved --cancel (deployer | owner)---> cancelled         (frees the share)
 *   posted   --verify (owner)--------------> verified          (vesting clock starts)
 *   posted   --reject (owner)--------------> rejected          (frees the share)
 *   verified --release (owner) x tranches--> paid              (each tranche checked on chain)
 *   posted/verified --cancel (owner)-------> cancelled         (what was released stays released)
 *
 * Returns an error string, or "" when allowed. The server runs it before the signature check and
 * again inside the atomic write.
 */
export function dealGate(d: Pick<SupplyDeal, "status">, action: DealAction, by: Party): string {
  const s = d.status;
  switch (action) {
    case "approve":
    case "decline":
      if (by !== "deployer") return "only the deployer wallet can decide a deal";
      return s === "offered" ? "" : `this deal is ${s}, not awaiting approval`;
    case "withdraw":
      if (by !== "kol") return "only the KOL can withdraw their offer";
      return s === "offered" ? "" : "only an open offer can be withdrawn";
    case "post":
      if (by !== "kol") return "only the KOL can submit their post";
      return s === "approved" ? "" : s === "offered" ? "the deployer has not approved this deal yet" : `this deal is ${s}`;
    case "cancel":
      if (by === "deployer") return s === "approved" || s === "offered" ? "" : "after the KOL posts, only the platform can cancel (dispute)";
      if (by === "owner") return ["offered", "approved", "posted", "verified"].includes(s) ? "" : `this deal is ${s}`;
      return "not your deal to cancel";
    case "verify":
    case "reject":
      if (by !== "owner") return "only the platform operator checks posts";
      return s === "posted" ? "" : "there is no submitted post to check";
    case "release":
      if (by !== "owner") return "only the platform operator releases escrow";
      return s === "verified" ? "" : "supply is released only after the post is verified";
    default:
      return "unknown action";
  }
}

/** Which tranche is next and whether it may be released at `nowSec`. */
export function nextTranche(d: SupplyDeal, nowSec: number): { index: number; amount: bigint; error: string } {
  const parts = trancheAmounts(d.amount, d.vesting.tranches);
  const index = d.releases.length;
  if (index >= parts.length) return { index, amount: 0n, error: "every tranche is already released" };
  const at = unlockAt(d, index);
  if (at == null) return { index, amount: parts[index], error: "the post is not verified yet" };
  if (nowSec < at) return { index, amount: parts[index], error: `tranche ${index + 1} unlocks at ${new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` };
  return { index, amount: parts[index], error: "" };
}

// ─── on-chain moves ─────────────────────────────────────────────────────────────────────────

export interface Move { token: string; from: string; to: string; value: bigint }

/**
 * Read a transaction's ERC-20 Transfers of `token` as one move between two wallets:
 * `value` = everything that left `from` in this token, `received` = what reached `to`.
 * A taxed token sends part elsewhere; the ledger records what left (or entered) escrow.
 */
export function moveOf(transfers: Move[], token: string, from: string, to: string, f: Family = "evm"): { left: bigint; received: bigint } {
  const k = (a: string) => addrKey(f, a);
  let left = 0n;
  let received = 0n;
  for (const t of transfers) {
    if (k(t.token) !== k(token)) continue;
    if (k(t.from) === k(from)) left += t.value;
    if (k(t.from) === k(from) && k(t.to) === k(to)) received += t.value;
  }
  return { left, received };
}

/** Solana has no Transfer events to read: a transaction's effect is the change in each owner's
 *  token balance (meta.pre/postTokenBalances). `left` = what `from` lost in `mint`, `received` =
 *  what `to` gained (a Token-2022 transfer fee makes these differ, like a taxed ERC-20). */
export interface SolTokenBalance { mint: string; owner?: string; uiTokenAmount: { amount: string } }
export function solanaMove(pre: SolTokenBalance[], post: SolTokenBalance[], mint: string, from: string, to: string): { left: bigint; received: bigint } {
  const bal = (xs: SolTokenBalance[], owner: string) =>
    xs.filter((b) => b.mint === mint && b.owner === owner).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
  const left = bal(pre, from) - bal(post, from);
  const received = bal(post, to) - bal(pre, to);
  return { left: left > 0n ? left : 0n, received: from === to ? 0n : received > 0n ? received : 0n };
}

// ─── canonical signed messages ──────────────────────────────────────────────────────────────
// Each names the subject and the decision, so a captured signature does one thing only.

const A = (a: string) => getAddress(a);
const T = (budgetId: string, a: string) => showAddr(familyOfBudget(budgetId), a);
const vest = (v: Vesting) => `cliff ${v.cliffDays}d, ${v.tranches} tranche(s) every ${v.trancheDays}d`;

export function budgetMessage(i: { chain: string; token: string; perDealBps: number; capBps: number; vesting: Vesting; open: boolean; issuedAt: number }): string {
  return [
    "UniPad KOL supply budget",
    `chain: ${i.chain}`,
    `token: ${showAddr(familyOfChain(i.chain), i.token)}`,
    `per deal: up to ${pct(i.perDealBps)} of supply (${i.perDealBps} bps)`,
    `total cap: ${pct(i.capBps)} of supply (${i.capBps} bps)`,
    `vesting: ${vest(i.vesting)}`,
    `open to offers: ${i.open ? "yes" : "no"}`,
    `issued: ${i.issuedAt}`,
  ].join("\n");
}

export function offerMessage(i: { budgetId: string; kol: string; payout: string; handle: string; bps: number; terms: string; issuedAt: number }): string {
  return [
    "UniPad KOL supply offer (paid promotion)",
    `budget: ${i.budgetId}`,
    `kol: ${A(i.kol)}`,
    `paid to: ${T(i.budgetId, i.payout)}`,
    `handle: ${i.handle}`,
    `share: ${pct(i.bps)} of supply (${i.bps} bps)`,
    `terms: ${i.terms}`,
    `issued: ${i.issuedAt}`,
  ].join("\n");
}

/** The deployer's approval: every number that decides what leaves escrow is in these bytes. */
export function approveMessage(d: Pick<SupplyDeal, "id" | "budgetId" | "kol" | "payout" | "bps" | "amount" | "terms" | "vesting">, symbol: string): string {
  return [
    "UniPad: I approve this paid KOL deal",
    `deal: ${d.id}`,
    `budget: ${d.budgetId}`,
    `kol: ${A(d.kol)}`,
    `paid to: ${T(d.budgetId, d.payout)}`,
    `share: ${pct(d.bps)} of supply = ${d.amount} raw ${symbol}`,
    `vesting: ${vest(d.vesting)}`,
    `terms: ${d.terms}`,
    "The post must be disclosed as paid promotion.",
  ].join("\n");
}

/** Every other deal action. `detail` binds what the action is about (post link, tx, reason). */
export function dealActionMessage(action: Exclude<DealAction, "approve">, dealId: string, detail = ""): string {
  return `UniPad KOL supply deal ${action}\ndeal: ${dealId}\ndetail: ${detail}`;
}

export function refundRequestMessage(budgetId: string, amount: string, issuedAt: number): string {
  return `UniPad KOL supply refund request\nbudget: ${budgetId}\namount: ${amount} raw\nissued: ${issuedAt}`;
}

export function refundRecordMessage(budgetId: string, refundId: string, txHash: string): string {
  return `UniPad KOL supply refund paid\nbudget: ${budgetId}\nrefund: ${refundId}\ntx: ${txHash}`;
}

export const fresh = (issuedAt: number, nowSec: number) => Number.isFinite(issuedAt) && issuedAt <= nowSec + 60 && nowSec - issuedAt <= SIG_TTL_SEC;

/** Raw units -> human string, trimmed. */
export function fmtRaw(raw: string | bigint, decimals: number, dp = 4): string {
  const v = BigInt(raw);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  let frac = (a % base).toString().padStart(decimals, "0").slice(0, dp).replace(/0+$/, "");
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${w}${frac ? "." + frac : ""}`;
}

/** Human amount -> raw units (floor), or null if malformed. */
export function toRaw(v: string, decimals: number): bigint | null {
  const s = String(v ?? "").replace(/,/g, "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** Starknet deployers sign SNIP-12 typed data, not text: this wraps the exact message (as a
 *  31-byte sha256 digest), so the account's signature binds the same bytes the text does. */
export function kolSupplyTypedData(text: string) {
  const digest = "0x" + sha256(stringToBytes(text)).slice(2, 64);
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      KolSupply: [
        { name: "action", type: "shortstring" },
        { name: "digest", type: "felt" },
      ],
    },
    primaryType: "KolSupply",
    domain: { name: "UniPad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { action: "kol supply", digest },
  } as const;
}

/** Where a token's page lives, per family. */
export function tokenHref(chain: string, token: string): string {
  const f = familyOfChain(chain);
  if (f === "starknet") return `/terminal/${token}?chain=starknet`;
  if (f === "solana") return `/token/${token}?chain=${chain}`;
  return `/token/${token}`;
}
