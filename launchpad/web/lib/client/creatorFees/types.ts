// YOUR CREATOR FEES: the one shape every chain's adapter fills, and the pure helpers the card and
// the "My launches" list share. Pure and dependency-free (no React, no wallet), so the node tests
// (scripts/creator-fees.test.mjs) drive the same code the page ships.
//
// THE RULE: a figure that could not be read is `null` and prints "-" (lib/format.ts DASH), never 0.
// Zero is a reading ("nothing waiting"); on a claim card a false zero tells the creator there is
// nothing to collect.

/** Where an amount comes from. Holder dividends and the holders' share are NOT the creator's and
 *  never appear as an item. */
export type FeeSource = "trade-fee" | "lp-fees" | "tax" | "escrow";

export const SOURCE_LABEL: Record<FeeSource, string> = {
  "trade-fee": "Trading fee share",
  "lp-fees": "LP fees, your share",
  tax: "Tax share",
  escrow: "Held payout (a transfer to you failed, retry)",
};

/** One transaction (or call) that pays the creator. Several items can share one action
 *  (collectFees pays both assets of a pool); `id` dedupes them. */
export type ClaimAction =
  | { kind: "evm"; id: string; label: string; chainId: number; to: string; data: string }
  | { kind: "starknet"; id: string; label: string; calls: { contract_address: string; entry_point: string; calldata: string[] }[] }
  | { kind: "ton"; id: string; label: string; to: string; amount: string }
  | { kind: "solana"; id: string; label: string; market: string; creator: string; treasury: string };

export interface CreatorFeeItem {
  source: FeeSource;
  /** Asset address / id ("" when only a USD figure is known). */
  asset: string;
  symbol: string;
  /** Raw units, or null when the amount is not known (only its USD is). */
  amountRaw: string | null;
  decimals: number;
  /** null = no price (or amount) known: prints "-". */
  usd: number | null;
  claim?: ClaimAction;
}

export interface FeeTotal {
  asset: string;
  symbol: string;
  amountRaw: string | null;
  decimals: number;
  usd: number | null;
}

export interface CreatorFeesView {
  chain: string;
  token: string;
  symbol: string;
  /** The connected wallet is the creator or its creator-fee recipient. The card shows only then. */
  isRecipient: boolean;
  /** Everything the card needs was read. False = parts below are missing (listed in `unread`). */
  readable: boolean;
  unread: string[];
  /** Claimable now, per source and asset (amount > 0 or unknown). */
  items: CreatorFeeItem[];
  /** Lifetime creator share, where readable. null = not readable here (prints "-"). */
  earned: FeeTotal[] | null;
  /** Paid out to the creator to date, where readable. */
  claimed: FeeTotal[] | null;
  /** Shown when nothing is claimable now: why, and when it will be. */
  whyNothing: string | null;
  /** Small print: what the figures mean, what is not yours. */
  notes: string[];
}

/** Hex addresses compare by value (Starknet / Sui / Aptos pad leading zeros differently, EVM by
 *  case); anything else (Solana base58, TON friendly) must match exactly. */
export function sameAddr(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const hex = /^0x[0-9a-fA-F]+$/;
  if (hex.test(a) && hex.test(b)) {
    try {
      return BigInt(a) === BigInt(b) && BigInt(a) !== 0n;
    } catch {
      return false;
    }
  }
  return a === b;
}

export function rawPositive(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined) return false;
  try {
    return BigInt(raw) > 0n;
  } catch {
    return false;
  }
}

/** Sum USD; any null makes the sum null (a partial sum must not pass for the whole). */
export function sumUsdOrNull(xs: (number | null | undefined)[]): number | null {
  let s = 0;
  for (const x of xs) {
    if (x === null || x === undefined || !Number.isFinite(x)) return null;
    s += x;
  }
  return s;
}

/** Each distinct action once, in the order the items name them. */
export function claimActions(items: CreatorFeeItem[]): ClaimAction[] {
  const seen = new Set<string>();
  const out: ClaimAction[] = [];
  for (const it of items) {
    if (!it.claim || seen.has(it.claim.id)) continue;
    seen.add(it.claim.id);
    out.push(it.claim);
  }
  return out;
}

/** USD claimable now: 0 with no items, null when any item has no USD or a part was not read
 *  (a partial sum must not pass for the whole). */
export function claimableUsd(v: Pick<CreatorFeesView, "items" | "readable">): number | null {
  if (!v.readable) return null;
  return sumUsdOrNull(v.items.map((i) => i.usd));
}

export function hasClaim(v: Pick<CreatorFeesView, "items">): boolean {
  return claimActions(v.items).length > 0;
}

/** Per-asset sum of two totals lists; null when either is null or an amount is unknown. */
export function addTotals(a: FeeTotal[] | null, b: FeeTotal[] | null): FeeTotal[] | null {
  if (!a || !b) return null;
  const out = new Map<string, FeeTotal>();
  for (const t of [...a, ...b]) {
    const k = t.asset.toLowerCase() || t.symbol;
    const cur = out.get(k);
    if (!cur) { out.set(k, { ...t }); continue; }
    if (cur.amountRaw === null || t.amountRaw === null) return null;
    cur.amountRaw = String(BigInt(cur.amountRaw) + BigInt(t.amountRaw));
    cur.usd = sumUsdOrNull([cur.usd, t.usd]);
  }
  return [...out.values()];
}

/** Items as totals (for "earned = claimed + claimable now"). */
export function itemsAsTotals(items: CreatorFeeItem[]): FeeTotal[] | null {
  if (items.some((i) => i.amountRaw === null)) return null;
  return items.map((i) => ({ asset: i.asset, symbol: i.symbol, amountRaw: i.amountRaw, decimals: i.decimals, usd: i.usd }));
}

/** Split a list into chunks of at most `n` (TON wallets take 4 messages per transaction). */
export function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** One claim's outcome, for the per-item result lines. */
export interface ClaimResult {
  id: string;
  label: string;
  ok: boolean;
  /** Transaction hash / signature ("" when the wallet did not report one). */
  hash: string;
  error?: string;
}

/** Results for a run that stopped part-way: landed ones keep their hash, the rest carry `error`. */
export function settleResults(actions: ClaimAction[], landed: Map<string, string>, error: string | null): ClaimResult[] {
  return actions.map((a) => (landed.has(a.id) ? { id: a.id, label: a.label, ok: true, hash: landed.get(a.id)! } : { id: a.id, label: a.label, ok: false, hash: "", error: error ?? "Not sent" }));
}
