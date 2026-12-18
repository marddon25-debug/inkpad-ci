// FEES WAITING TO BE CLAIMED: the shapes /api/fees answers with, and the arithmetic behind them.
//
// Pure and dependency-free: the owner page (/dev/fees), the token page's "Fees waiting" row, the
// server reader (lib/server/fees.ts) and the node tests (scripts/fees.test.mjs) share it.
//
// THE RULE EVERY FIGURE HERE FOLLOWS ("untested is not clean"): a value that could not be read is
// `null` and prints "Unread", never 0. Zero is a reading ("this position has earned nothing yet"),
// and on a fees page a false zero is the worst possible error: it tells the owner there is nothing
// to collect.

// ── Uniswap v3: what a position is owed right now ──────────────────────────────────────────────
//
// The pool's own accounting, the same arithmetic `Position.update` runs inside `burn(.., 0)` (the
// poke `TimelockLocker.collectFees` does before `collect`). Checked against an eth_call of
// collectFees on Arc mainnet: equal to the unit on every live position (see scripts/fees.test.mjs).

const Q128 = 1n << 128n;
const M256 = 1n << 256n;
/** uint256 subtraction that wraps, as Solidity <0.8 (the v3 core) does for fee growth. */
export const subWrap = (a: bigint, b: bigint): bigint => (((a - b) % M256) + M256) % M256;

export interface V3PositionRead {
  liquidity: bigint;
  feeGrowthInside0LastX128: bigint;
  feeGrowthInside1LastX128: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
}
export interface V3PoolRead {
  tick: number;
  feeGrowthGlobal0X128: bigint;
  feeGrowthGlobal1X128: bigint;
  /** ticks(tickLower).feeGrowthOutside{0,1}X128 */
  lowerOutside0: bigint;
  lowerOutside1: bigint;
  /** ticks(tickUpper).feeGrowthOutside{0,1}X128 */
  upperOutside0: bigint;
  upperOutside1: bigint;
}

/** Fees a v3 position would collect now (token0, token1): tokensOwed plus growth since the last poke. */
export function v3OwedFees(p: V3PositionRead, pool: V3PoolRead, tickLower: number, tickUpper: number): { owed0: bigint; owed1: bigint } {
  const inside = (global: bigint, lowerOut: bigint, upperOut: bigint) => {
    const below = pool.tick >= tickLower ? lowerOut : subWrap(global, lowerOut);
    const above = pool.tick < tickUpper ? upperOut : subWrap(global, upperOut);
    return subWrap(subWrap(global, below), above);
  };
  const in0 = inside(pool.feeGrowthGlobal0X128, pool.lowerOutside0, pool.upperOutside0);
  const in1 = inside(pool.feeGrowthGlobal1X128, pool.lowerOutside1, pool.upperOutside1);
  // Position.update truncates the product to uint128; a locked launch position never comes close.
  return {
    owed0: p.tokensOwed0 + (subWrap(in0, p.feeGrowthInside0LastX128) * p.liquidity) / Q128,
    owed1: p.tokensOwed1 + (subWrap(in1, p.feeGrowthInside1LastX128) * p.liquidity) / Q128,
  };
}

/** `TimelockLocker._split`, to the unit: the creator's cut is `creatorFeeBps` of the fees, less the
 *  platform's `platformShareBps` of that cut (0 on a locker without it); the platform gets the rest. */
export function evmLockerSplit(amount: bigint, creatorFeeBps: number, platformShareBps: number): { creator: bigint; platform: bigint } {
  if (amount <= 0n) return { creator: 0n, platform: 0n };
  let creator = (amount * BigInt(creatorFeeBps)) / 10_000n;
  creator -= (creator * BigInt(platformShareBps)) / 10_000n;
  return { creator, platform: amount - creator };
}

/** A STARKPad locker's split of one side of the fees that will arrive, as `collect` pays it
 *  (cairo/starkpad/src/locker.cairo, fee_locker.cairo; the quote side matches
 *  lib/server/starknet/rewards.ts `pendingHolders`). The creator's tax is its share of the pool
 *  fee; the platform's part is its fee's share of the POOL fee (fee locker) or `platformBps` of
 *  what is left after the tax (older lockers); `holdersBps` of the rest goes to holders (quote side:
 *  as rewards; token side: burned); the creator keeps the remainder. `burnBps` burns part of the
 *  tax's token side. Community flags move the creator's parts to the holders. */
export function starknetSplit(
  arriving: bigint,
  o: {
    side: "quote" | "token"; poolFeeX128: bigint; taxBps: number; burnBps?: number; platformBps: number; holdersBps: number; feeLocker: boolean; creatorCommunity?: boolean; taxCommunity?: boolean;
    /** STARKPad v7: the launch's split (get_split). Creator / marketing are rounded down as the contract does; quote side:
     *  the rest is the buyback (holders' if no buyback); token side: holders' + buyback's parts + dust are burned
     *  (counted under `holders`, like the tax burn). */
    v7?: { buybackBps: number; marketingBps: number; creatorBps: number };
  },
): { creator: bigint; platform: bigint; holders: bigint; marketing?: bigint; buyback?: bigint } {
  if (arriving <= 0n || o.poolFeeX128 <= 0n) return { creator: 0n, platform: 0n, holders: 0n, ...(o.v7 ? { marketing: 0n, buyback: 0n } : {}) };
  const share = (bps: number) => (arriving * ((BigInt(bps) << 128n) / 10_000n)) / o.poolFeeX128;
  const tax = o.taxBps ? share(o.taxBps) : 0n;
  const taxBurn = o.side === "token" ? (tax * BigInt(o.burnBps ?? 0)) / 10_000n : 0n;
  const platform = o.feeLocker ? share(o.platformBps) : ((arriving - tax) * BigInt(o.platformBps)) / 10_000n;
  const base = arriving - tax - platform;
  if (o.v7) {
    const marketing = (base * BigInt(o.v7.marketingBps)) / 10_000n;
    const creatorPart = (base * BigInt(o.v7.creatorBps)) / 10_000n;
    const taxKeptV7 = tax - taxBurn;
    let holdersPart: bigint, buyback: bigint;
    if (o.side === "token") { holdersPart = base - marketing - creatorPart; buyback = 0n; } // burned
    else if (o.v7.buybackBps > 0) { holdersPart = (base * BigInt(o.holdersBps)) / 10_000n; buyback = base - holdersPart - marketing - creatorPart; }
    else { holdersPart = base - marketing - creatorPart; buyback = 0n; }
    return { platform, holders: holdersPart + taxBurn, creator: creatorPart + taxKeptV7, marketing, buyback };
  }
  const holders = (base * BigInt(o.holdersBps)) / 10_000n;
  const creatorRest = base - holders;
  const taxKept = tax - taxBurn;
  return {
    platform,
    holders: holders + taxBurn + (o.creatorCommunity ? creatorRest : 0n) + (o.taxCommunity ? taxKept : 0n),
    creator: (o.creatorCommunity ? 0n : creatorRest) + (o.taxCommunity ? 0n : taxKept),
  };
}

/** The STARKPad curve pad's LP split (`_settle_lp`): `lpCreatorShareBps` to the creator (or burned /
 *  to holders in community mode), the rest to the platform. */
export function curveLpSplit(amount: bigint, lpCreatorShareBps: number): { creator: bigint; platform: bigint } {
  const creator = (amount * BigInt(lpCreatorShareBps)) / 10_000n;
  return { creator, platform: amount - creator };
}

// ── what /api/fees answers ─────────────────────────────────────────────────────────────────────

/** One asset amount, raw units. `usd` null = no price for it (or the amount itself unread). */
export interface FeeAmount {
  asset: string;
  symbol: string;
  decimals: number;
  raw: string;
  usd: number | null;
}

/** Where a launch's liquidity is, as far as fees go. */
export type LpState =
  | "ok" // read: `amounts` is what collecting would pay now
  | "unread" // the reads did not come back
  | "in-pool" // a v2 pair: fees compound in the pair, nothing separate to claim
  | "burned" // LP at the dead address: its fees can never be collected by anyone
  | "trade-fee" // Arc v4 hook launch: LP locked forever in the venue; creator revenue is the hook's per-trade fee
  | "platform-lock" // Arc launcher: LP locked 90 days in the venue, then released to the platform owner
  | "on-curve" // still bonding: no LP yet; curve fees are paid on each trade
  | "withdrawn" // the lock was released
  | "none"; // no locked position found for this launch

export interface FeeSplitUsd {
  creator: number | null;
  platform: number | null;
  holders: number | null;
}

export interface LpFees {
  state: LpState;
  venue: "v3" | "v2" | "ekubo" | "curve" | "";
  /** The contract holding the position (and where Collect goes). */
  locker: string;
  /** Total fees collecting would pay now, per asset. */
  amounts: FeeAmount[];
  /** USD of the creator / platform / holders shares. null = Unread. */
  usd: FeeSplitUsd;
  /** Human split, e.g. "50% creator, 50% platform". */
  splitNote: string;
  /** Who the creator share goes to when it is not the creator (community / reassigned). */
  creatorTo?: "creator" | "reassigned" | "community";
  /** A collect transaction a connected wallet can sign (permissionless). Absent when none exists. */
  collect?: { kind: "evm"; chainId: number; to: string; fn: "collectFees"; args: [string] } | { kind: "starknet"; calls: { contract_address: string; entry_point: string; calldata: string[] }[] };
  note?: string;
  /** The creator's share of `amounts`, per asset, as collecting would pay it (empty share in community mode). */
  creatorAmounts?: FeeAmount[];
}

/** Creator revenue booked somewhere and not paid out yet. */
export interface CreatorHeld {
  /** Undistributed creator tax sitting in the RewardsVault (all of it: creator, marketing and holder slices). */
  vault: { address: string; amounts: FeeAmount[]; usd: number | null; creatorUsd: number | null; distribute: boolean; creatorAmounts?: FeeAmount[] } | null;
  /** Holder rewards booked and not claimed yet (vault reserves, STARKPad token rewards, community epochs). */
  holdersUnclaimed: { amounts: FeeAmount[]; usd: number | null } | null;
  /** F-1 fee escrow entries (locker / router `escrowedOf`) for the creator side. null = contract has none. */
  escrow: { amounts: FeeAmount[]; usd: number | null; entries?: EscrowEntry[] } | null;
}

/** One non-zero creator-side escrow entry: who it is booked to, on which contract. */
export interface EscrowEntry extends FeeAmount {
  contract: string;
  holder: string;
  /** "locker": TimelockLocker.claimEscrow(asset, to). "router": the pad router (ABI varies). */
  kind: "locker" | "router";
}

export interface PlatformHeld {
  /** The platform's share of uncollected LP fees (same as lp.usd.platform). */
  lpUsd: number | null;
  /** F-1 fee escrow entries booked for the platform. null = contract has none. */
  escrow: { amounts: FeeAmount[]; usd: number | null } | null;
}

export interface FeeRow {
  chain: string;
  token: string;
  symbol: string;
  name: string;
  /** In-app link (no basePath). */
  href: string;
  lp: LpFees;
  creator: CreatorHeld;
  platform: PlatformHeld;
  /** Sums for the table (null = something in it could not be read). */
  creatorUsd: number | null;
  platformUsd: number | null;
  totalUsd: number | null;
  /** The reads that did not come back, in words. Empty is the normal case. */
  unread: string[];
  /** The launch's creator (who the creator share is for), for the per-creator view. */
  creatorAddress: string;
  /** Creator fees PAID to date (and the platform's LP share received), from the fee-history indexer. */
  paid: PaidHistory;
  /** Addresses the creator share is paid to besides `creatorAddress` (reassigned LP receiver, split-vault payee, Starknet receivers). */
  payees?: string[];
}

/** Fees already paid, from logs. While the backfill is incomplete `state` is "syncing" and the amounts
 *  are NOT shown: a partial sum must never read as the total. */
export interface PaidHistory {
  state: "synced" | "syncing" | "unread";
  /** Share of history indexed, 0..1. */
  progress: number;
  creator: FeeAmount[];
  creatorUsd: number | null;
  platformLp: FeeAmount[];
  platformLpUsd: number | null;
  /** In words: where the paid figure comes from (LP share, vault payouts, direct tax). */
  note: string;
}

export type ChainStatus = "ok" | "partial" | "unread" | "none" | "not-live";

export interface ChainFees {
  chain: string;
  label: string;
  /** EVM chain id (for a wallet to switch to before signing). Absent off EVM. */
  chainId?: number;
  status: ChainStatus;
  /** Plain line for the status ("No launches yet", "3 of 8 tokens unread"). */
  note: string;
  rows: FeeRow[];
  totals: { creatorUsd: number; platformUsd: number; totalUsd: number; unreadRows: number; paidCreatorUsd: number | null; paidPlatformUsd: number | null };
  /** False while the paid-history indexer is switched off (FEES_HISTORY unset): the page shows pending only. */
  historyEnabled: boolean;
  /** The fee-history indexer: "synced", or "syncing" with its progress (0..1). */
  history: { state: "synced" | "syncing" | "unread" | "none"; progress: number; note: string };
  /** Capabilities of this chain's contracts, in words (e.g. "Locker has no fee escrow"). */
  facts: string[];
  at: number;
}

/** Add USD figures; any null makes the sum null (a partial sum must not pass for the whole). */
export function sumUsd(xs: (number | null | undefined)[]): number | null {
  let s = 0;
  for (const x of xs) {
    if (x === null || x === undefined || !Number.isFinite(x)) return null;
    s += x;
  }
  return s;
}

/** USD of a raw amount at a unit price. null when the price is unknown (0 or missing). */
export function rawUsd(raw: bigint, decimals: number, unitUsd: number | null | undefined): number | null {
  if (raw === 0n) return 0;
  if (!(typeof unitUsd === "number" && unitUsd > 0)) return null;
  // two-step so an 18-dp amount of a cheap token keeps its precision
  const whole = Number(raw / 10n ** BigInt(decimals));
  const frac = Number(raw % 10n ** BigInt(decimals)) / 10 ** decimals;
  return (whole + frac) * unitUsd;
}

/** Chain totals: rows whose figure is unread are counted, not summed (and not shown as 0). */
export function chainTotals(rows: Pick<FeeRow, "creatorUsd" | "platformUsd" | "totalUsd" | "unread" | "paid">[]): ChainFees["totals"] {
  let creatorUsd = 0, platformUsd = 0, totalUsd = 0, unreadRows = 0;
  // paid totals exist only when EVERY row's history is synced and priced; otherwise null (never partial)
  let paidCreatorUsd: number | null = 0, paidPlatformUsd: number | null = 0;
  for (const r of rows) {
    if (r.creatorUsd === null || r.platformUsd === null || r.totalUsd === null || r.unread.length) unreadRows++;
    creatorUsd += r.creatorUsd ?? 0;
    platformUsd += r.platformUsd ?? 0;
    totalUsd += r.totalUsd ?? 0;
    const synced = r.paid?.state === "synced";
    paidCreatorUsd = synced && paidCreatorUsd !== null && r.paid.creatorUsd !== null ? paidCreatorUsd + r.paid.creatorUsd : null;
    paidPlatformUsd = synced && paidPlatformUsd !== null && r.paid.platformLpUsd !== null ? paidPlatformUsd + r.paid.platformLpUsd : null;
  }
  return { creatorUsd, platformUsd, totalUsd, unreadRows, paidCreatorUsd, paidPlatformUsd };
}

/** What a paid-to-date cell says: the amount once synced, "Syncing (x% of history)" before. */
export function paidText(p: Pick<PaidHistory, "state" | "progress" | "creatorUsd"> | null | undefined, usd: number | null | undefined = p?.creatorUsd): string {
  if (!p || p.state === "unread") return "Unread";
  if (p.state === "syncing") return `Syncing (${Math.floor(p.progress * 100)}% of history)`;
  return fmtFeeUsd(usd);
}

/** One creator across their launches: pending and paid, summed (null = something unread or syncing). */
export interface CreatorGroup { creator: string; chains: string[]; tokens: { chain: string; token: string; symbol: string; href: string }[]; pendingUsd: number | null; paid: { state: "synced" | "syncing" | "unread"; progress: number; usd: number | null } }

export function groupByCreator(rows: FeeRow[]): CreatorGroup[] {
  const m = new Map<string, CreatorGroup>();
  for (const r of rows) {
    const key = (r.creatorAddress || "unknown").toLowerCase();
    let g = m.get(key);
    if (!g) m.set(key, (g = { creator: r.creatorAddress || "unknown", chains: [], tokens: [], pendingUsd: 0, paid: { state: "synced", progress: 1, usd: 0 } }));
    if (!g.chains.includes(r.chain)) g.chains.push(r.chain);
    g.tokens.push({ chain: r.chain, token: r.token, symbol: r.symbol, href: r.href });
    g.pendingUsd = g.pendingUsd === null || r.creatorUsd === null ? null : g.pendingUsd + r.creatorUsd;
    const p = r.paid;
    if (p.state === "unread" || g.paid.state === "unread") g.paid = { state: "unread", progress: 0, usd: null };
    else if (p.state === "syncing" || g.paid.state === "syncing") g.paid = { state: "syncing", progress: Math.min(g.paid.state === "syncing" ? g.paid.progress : 1, p.state === "syncing" ? p.progress : 1), usd: null };
    else g.paid = { state: "synced", progress: 1, usd: g.paid.usd === null || p.creatorUsd === null ? null : g.paid.usd + p.creatorUsd };
  }
  return [...m.values()];
}

/** "$1.23", "$12.3K", "<$0.01", or "Unread". */
export function fmtFeeUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "Unread";
  if (v === 0) return "$0";
  if (v < 0.01) return "<$0.01";
  if (v < 1000) return `$${v.toFixed(2)}`;
  if (v < 1e6) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${(v / 1e6).toFixed(2)}M`;
}

/** A raw amount in whole units, short ("1.28", "1.36M"). */
export function fmtRaw(raw: string, decimals: number): string {
  let b: bigint;
  try {
    b = BigInt(raw);
  } catch {
    return "?";
  }
  if (b === 0n) return "0";
  const n = Number(b / 10n ** BigInt(decimals)) + Number(b % 10n ** BigInt(decimals)) / 10 ** decimals;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  if (n >= 1) return n.toFixed(2);
  return n.toPrecision(2);
}

/** What the LP cell says when there is no figure to print. */
export function lpStateText(s: LpState): string {
  switch (s) {
    case "in-pool": return "In pool, not claimable";
    case "burned": return "Burned, not claimable";
    case "trade-fee": return "Locked forever, earns from the trade fee";
    case "platform-lock": return ""; // not shown anywhere (owner, 2026-11-02)
    case "on-curve": return "On curve, paid per trade";
    case "withdrawn": return "Lock released";
    case "none": return "No lock found";
    case "unread": return "Unread";
    default: return "";
  }
}
