// Pure helpers behind /governance and /rewards: no network, no wallet, no React, so
// scripts/dao-ui.test.mjs can pin every rule the pages show. All money is bigint; nothing
// here goes through a JS number on the way to a figure the user acts on.

export const USDC_DECIMALS = 6;
export const ARCP_DECIMALS = 18;
/** The launchpad's platform fee on every trade, as bps of the trade. FeeRouter splits THIS. */
export const TRADE_FEE_BPS = 100;
export const YEAR_SECONDS = 365n * 24n * 3600n;
const E18 = 10n ** 18n;

// ───────────────────────────── amounts ─────────────────────────────

const group = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** bigint units → "1,234.5678". Rounds DOWN (a balance shown must never exceed the real one);
 *  a non-zero amount below the last shown digit renders as "<0.0001", never as "0". */
export function fmtUnits(v: bigint, decimals: number, maxFrac = 4): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = a % base;
  const shown = Math.min(maxFrac, decimals);
  let fracStr = shown > 0 ? frac.toString().padStart(decimals, "0").slice(0, shown).replace(/0+$/, "") : "";
  if (whole === 0n && fracStr === "" && frac > 0n) return `${neg ? "-" : ""}<0.${"0".repeat(Math.max(0, shown - 1))}1`;
  if (fracStr === "0") fracStr = "";
  return `${neg ? "-" : ""}${group(whole.toString())}${fracStr ? `.${fracStr}` : ""}`;
}

/** A typed amount → bigint units, or null when it is not a plain positive decimal that fits
 *  `decimals`. Never rounds: "1.0000001" with 6 decimals is refused, not truncated. */
export function parseAmount(input: string, decimals: number): bigint | null {
  const s = input.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  const v = BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
  return v > 0n ? v : null;
}

// ───────────────────────────── fee split ─────────────────────────────

export const SPLIT_KEYS = ["creator", "holders", "referrer", "airdrop", "stakers", "treasury"] as const;
export type SplitKey = (typeof SPLIT_KEYS)[number];

export const SPLIT_LABELS: Record<SplitKey, { label: string; who: string }> = {
  creator: { label: "Creator", who: "the launch's creator, claimable any time" },
  holders: { label: "Holders", who: "that token's holders, time-weighted, paid per epoch" },
  referrer: { label: "Referrer", who: "the trader's on-chain referrer (airdrop pool if none)" },
  airdrop: { label: "Airdrop", who: "traders, pro-rata to fees they paid, per epoch" },
  stakers: { label: "Stakers", who: "streamed to staked ARCP over 7 days" },
  treasury: { label: "Treasury", who: "the DAO timelock" },
};

export interface SplitPart {
  key: SplitKey;
  label: string;
  who: string;
  bps: number;
  /** share of the fee, percent (3000 bps → 30) */
  pctOfFee: number;
  /** share of the TRADE, percent (3000 bps of a 1% fee → 0.3) */
  pctOfTrade: number;
}

/** FeeRouter.split() (a 6-tuple of bps, as viem returns a multi-output getter) → labelled
 *  parts. `ok` is false when the bps do not add up to exactly 100% - the contract refuses such
 *  a split, so seeing one means the read is wrong, and the page says so instead of drawing it. */
export function splitParts(split: readonly (number | bigint)[], tradeFeeBps = TRADE_FEE_BPS): { parts: SplitPart[]; ok: boolean } {
  if (!Array.isArray(split) || split.length !== SPLIT_KEYS.length) return { parts: [], ok: false };
  const bps = split.map((v) => Number(v));
  const sum = bps.reduce((a, b) => a + b, 0);
  const parts = SPLIT_KEYS.map((key, i) => ({
    key,
    ...SPLIT_LABELS[key],
    bps: bps[i],
    pctOfFee: bps[i] / 100,
    pctOfTrade: (bps[i] * tradeFeeBps) / 1_000_000,
  }));
  return { parts, ok: sum === 10_000 && bps.every((b) => Number.isInteger(b) && b >= 0) };
}

// ───────────────────────────── staking ─────────────────────────────

/** The reward stream CURRENTLY flowing, annualised: rewardRateX18 x 365d / 1e18 in reward
 *  units. Zero once the period has finished. This is a rate, not a promise: the stream ends at
 *  `periodFinish` unless new fees arrive, and the page labels it that way. */
export function streamPerYear(rateX18: bigint, periodFinish: bigint, now: bigint): bigint {
  if (now >= periodFinish || rateX18 <= 0n) return 0n;
  return (rateX18 * YEAR_SECONDS) / E18;
}

/** What `perStaked` staked units would receive of `streamYear` today: a share of the
 *  stream, never a percentage yield (ARCP has no price this page could divide by). */
export function streamShare(streamYear: bigint, totalStaked: bigint, perStaked: bigint): bigint {
  if (totalStaked <= 0n || streamYear <= 0n) return 0n;
  return (streamYear * perStaked) / totalStaked;
}

export type CooldownState = "none" | "cooling" | "ready";
export function cooldownState(amount: bigint, readyAt: bigint, now: bigint): CooldownState {
  if (amount <= 0n) return "none";
  return now >= readyAt ? "ready" : "cooling";
}

// ───────────────────────────── governor ─────────────────────────────

/** OpenZeppelin Governor's ProposalState enum, in order. */
export const PROPOSAL_STATES = ["Pending", "Active", "Canceled", "Defeated", "Succeeded", "Queued", "Expired", "Executed"] as const;
export type ProposalStateName = (typeof PROPOSAL_STATES)[number] | "Unknown";
export function proposalStateName(n: number | bigint | undefined): ProposalStateName {
  const i = Number(n);
  return Number.isInteger(i) && i >= 0 && i < PROPOSAL_STATES.length ? PROPOSAL_STATES[i] : "Unknown";
}

/** GovernorCountingSimple counts FOR + ABSTAIN toward quorum. Returns progress in bps
 *  (capped at 10000) and whether it is met; quorum 0 (unknown or not yet fixed) → not met. */
export function quorumProgress(forVotes: bigint, abstainVotes: bigint, quorum: bigint): { bps: number; met: boolean } {
  if (quorum <= 0n) return { bps: 0, met: false };
  const counted = forVotes + abstainVotes;
  const bps = counted >= quorum ? 10_000 : Number((counted * 10_000n) / quorum);
  return { bps, met: counted >= quorum };
}

/** First non-empty line of a proposal description, without a leading markdown "#". */
export function proposalTitle(description: string): string {
  const line = (description || "").split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  const t = line.replace(/^#+\s*/, "");
  return t.length > 120 ? `${t.slice(0, 117)}…` : t || "(untitled proposal)";
}

/** Inclusive [from, to] block ranges of at most `step` blocks each, for chunked getLogs. */
export function blockRanges(from: bigint, to: bigint, step: bigint): [bigint, bigint][] {
  if (step <= 0n) throw new Error("step must be positive");
  const out: [bigint, bigint][] = [];
  for (let a = from; a <= to; a += step) {
    const b = a + step - 1n;
    out.push([a, b < to ? b : to]);
  }
  return out;
}

// ───────────────────────────── epochs ─────────────────────────────

export type EpochStatus = "challenge" | "claimable" | "claimed" | "expired" | "vetoed";

export interface EpochOnchain {
  asset: string;
  root: string;
  claimableAt: bigint;
  expiresAt: bigint;
  total: bigint;
  claimed: bigint;
  vetoed: boolean;
  swept: boolean;
}

/** One account's standing in one epoch. Claimed wins (a paid claim stays paid whatever happens
 *  to the epoch later); vetoed beats every time-based state; then swept/past-expiry is expired;
 *  before `claimableAt` it is still in its challenge window. */
export function epochStatus(e: Pick<EpochOnchain, "claimableAt" | "expiresAt" | "vetoed" | "swept">, claimedByAccount: boolean, now: bigint): EpochStatus {
  if (claimedByAccount) return "claimed";
  if (e.vetoed) return "vetoed";
  if (e.swept || now >= e.expiresAt) return "expired";
  if (now < e.claimableAt) return "challenge";
  return "claimable";
}

export const EPOCH_STATUS_LABEL: Record<EpochStatus, string> = {
  challenge: "In challenge window",
  claimable: "Claimable",
  claimed: "Claimed",
  expired: "Expired",
  vetoed: "Vetoed",
};

export type Hex = `0x${string}`;
export interface EpochFile {
  id: number;
  chainId: number;
  asset: string;
  root: string;
  total: string;
  claims: Record<string, { amount: string; proof: string[] }>;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;

/** Shape-check a fetched /dao-epochs/<chainId>/<id>.json. Null when it is not one. */
export function parseEpochFile(v: unknown): EpochFile | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!Number.isInteger(o.id) || !Number.isInteger(o.chainId)) return null;
  if (typeof o.root !== "string" || !HEX32.test(o.root)) return null;
  if (!o.claims || typeof o.claims !== "object") return null;
  return o as unknown as EpochFile;
}

/** The account's leaf in an epoch file - address match is case-insensitive (the file is keyed
 *  by checksum address). Null when the account has no claim or the entry is malformed. */
export function claimInFile(file: EpochFile, account: string): { amount: bigint; proof: Hex[] } | null {
  const want = account.toLowerCase();
  for (const [addr, c] of Object.entries(file.claims)) {
    if (addr.toLowerCase() !== want) continue;
    if (!c || typeof c.amount !== "string" || !/^\d+$/.test(c.amount) || !Array.isArray(c.proof)) return null;
    if (!c.proof.every((p) => typeof p === "string" && HEX32.test(p))) return null;
    const amount = BigInt(c.amount);
    return amount > 0n ? { amount, proof: c.proof as Hex[] } : null;
  }
  return null;
}

export interface EpochRow {
  id: number;
  asset: string;
  status: EpochStatus;
  amount: bigint;
  proof: Hex[];
  claimableAt: bigint;
  expiresAt: bigint;
}

export interface ClaimBundle {
  /** asset (lowercase) → the claimMany arguments for that asset's claimable rows */
  byAsset: Record<string, { ids: bigint[]; amounts: bigint[]; proofs: Hex[][]; total: bigint }>;
  /** every claimable row, all assets, in id order: one claimMany covers them all */
  ids: bigint[];
  amounts: bigint[];
  proofs: Hex[][];
  /** asset (lowercase) → status → summed amount (what the summary tiles show) */
  totals: Record<string, Partial<Record<EpochStatus, bigint>>>;
}

/** Fold the account's rows into one claimMany call (claimable rows only) plus per-status totals.
 *  claimMany pays each id in its own epoch asset, so mixing assets in one call is fine. */
export function aggregateClaims(rows: EpochRow[]): ClaimBundle {
  const out: ClaimBundle = { byAsset: {}, ids: [], amounts: [], proofs: [], totals: {} };
  for (const r of [...rows].sort((a, b) => a.id - b.id)) {
    const asset = r.asset.toLowerCase();
    const t = (out.totals[asset] ??= {});
    t[r.status] = (t[r.status] ?? 0n) + r.amount;
    if (r.status !== "claimable") continue;
    const b = (out.byAsset[asset] ??= { ids: [], amounts: [], proofs: [], total: 0n });
    b.ids.push(BigInt(r.id));
    b.amounts.push(r.amount);
    b.proofs.push(r.proof);
    b.total += r.amount;
    out.ids.push(BigInt(r.id));
    out.amounts.push(r.amount);
    out.proofs.push(r.proof);
  }
  return out;
}

// ───────────────────────────── referrals ─────────────────────────────

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDR = /^0x0{40}$/i;

export type BindOffer =
  | { ok: true; referrer: string }
  | { ok: false; reason: "no-account" | "already-bound" | "no-stored-ref" | "self" | "cycle" };

/** Whether to offer "Bind referrer": the account has no on-chain referrer, a valid ?ref was
 *  captured, it is not the account itself, and binding would not make a 2-cycle (the
 *  registry reverts on both). `storedRefReferrer` is referrerOf(stored), when known. */
export function bindOffer(input: { account?: string; onchainReferrer?: string; stored?: string; storedRefReferrer?: string }): BindOffer {
  const { account, onchainReferrer, stored, storedRefReferrer } = input;
  if (!account || !ADDR.test(account)) return { ok: false, reason: "no-account" };
  if (onchainReferrer && ADDR.test(onchainReferrer) && !ZERO_ADDR.test(onchainReferrer)) return { ok: false, reason: "already-bound" };
  if (!stored || !ADDR.test(stored) || ZERO_ADDR.test(stored)) return { ok: false, reason: "no-stored-ref" };
  if (stored.toLowerCase() === account.toLowerCase()) return { ok: false, reason: "self" };
  if (storedRefReferrer && storedRefReferrer.toLowerCase() === account.toLowerCase()) return { ok: false, reason: "cycle" };
  return { ok: true, referrer: stored };
}

/** Seconds → "2d 4h" / "3h 12m" / "45s". */
export function fmtDuration(sec: number | bigint): string {
  let s = Math.max(0, Number(sec));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  if (d > 0) return `${d}d${h ? ` ${h}h` : ""}`;
  if (h > 0) return `${h}h${m ? ` ${m}m` : ""}`;
  if (m > 0) return `${m}m`;
  return `${Math.floor(s)}s`;
}
