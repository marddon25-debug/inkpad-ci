/** Sui trade-path speed helpers (pure): the chart row a trade will leave, computed from the quote and
 *  the market read it was priced on, so the chart moves the moment the effects come back instead of
 *  when the GraphQL index catches up (~1-5 s later). The indexed row (same digest) replaces it.
 *
 *  Same units as lib/move/moveTrades.ts `suiTradeToTrade`: `priceBase` = the spot the trade leaves
 *  behind (post-trade reserves), `baseAmount` = paid incl. fee (buy) / received (sell). */
import type { OptimisticTrade } from "@/lib/client/liveTrades";

export interface SuiReserves { vN: bigint; vT: bigint }
export interface SuiFill {
  side: "buy" | "sell";
  /** buy: entered the curve (excl. fee). sell: unused. */
  suiIn?: bigint;
  fee: bigint;
  appFee?: bigint;
  premium?: bigint;
  /** buy: tokens bought. sell: tokens sold. */
  tokens: bigint;
  /** sell: SUI the seller receives. */
  suiOut?: bigint;
}

const units = (raw: bigint, d: number) => Number(raw) / 10 ** d;

/** Post-trade spot (SUI per whole token) and the row's amounts. Null when the figures can't make one. */
export function suiOptimisticRow(r: SuiReserves, f: SuiFill, decimals: number, nativeDecimals: number, trader: string, digest: string, nowMs = Date.now()): OptimisticTrade | null {
  if (f.tokens <= 0n) return null;
  let n: bigint, t: bigint, paid: bigint;
  if (f.side === "buy") {
    const suiIn = f.suiIn ?? 0n;
    n = r.vN + suiIn;
    t = r.vT - f.tokens;
    paid = suiIn + f.fee + (f.appFee ?? 0n) + (f.premium ?? 0n);
  } else {
    const out = f.suiOut ?? 0n;
    // the reserves pay the seller's SUI plus the fees taken from it
    n = r.vN - (out + f.fee + (f.appFee ?? 0n));
    t = r.vT + f.tokens;
    paid = out;
  }
  if (n <= 0n || t <= 0n) return null;
  const tokens = units(f.tokens, decimals);
  return {
    time: Math.floor(nowMs / 1000),
    side: f.side,
    priceBase: units(n, nativeDecimals) / units(t, decimals),
    baseAmount: units(paid, nativeDecimals),
    tokenAmount: tokens,
    trader,
    txHash: digest,
    venue: "pool",
  };
}

/** A transaction prepared ahead of the click (pointer reached the button): reused only for the exact
 *  same inputs and while it is young, so the click goes straight to the wallet. */
export interface Prepared<T> { key: string; at: number; value: T }
export const PREPARED_MAX_AGE_MS = 8_000;
export function freshPrepared<T>(p: Prepared<T> | null, key: string, now = Date.now()): T | null {
  return p && p.key === key && now - p.at < PREPARED_MAX_AGE_MS ? p.value : null;
}
