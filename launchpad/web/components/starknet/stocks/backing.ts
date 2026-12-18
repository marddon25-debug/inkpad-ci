// "1:1 backed": an S- token's supply on Starknet next to the real stock tokens locked in its collateral router on
// Robinhood Chain (design invariant I7: locked >= supply). Bigint ratio math, so 18-dp amounts never round through a
// JS number. Unknown = "-". Pure: tested in scripts/starknet-stocks-b-ui.test.mjs.
import { DASH, fmtWei } from "@/lib/format";

export type BackingStatus = "backed" | "short" | "none" | "unknown";
export interface BackingRow {
  ticker: string; name: string; symbol: string; decimals: number;
  /** Starknet: the S- token and its total supply (raw). */
  sToken: string; supply: string | null;
  /** Robinhood Chain: the real token, its collateral router and the router's balance of it (raw). */
  token: string; router: string; locked: string | null;
}

/** locked / supply, scaled by 1e6 (1_000_000n = exactly 1:1). null = unknown, or nothing issued yet. */
export function backingRatio(supply: bigint | null, locked: bigint | null): bigint | null {
  if (supply === null || locked === null || supply < 0n || locked < 0n) return null;
  if (supply === 0n) return null;
  return (locked * 1_000_000n) / supply;
}

/** backed: every S- token has its real token locked (more is normal while transfers are in flight);
 *  short: fewer locked than issued (the watchdog pauses sales); none: nothing issued yet; unknown: a read failed. */
export function backingStatus(supply: bigint | null, locked: bigint | null): BackingStatus {
  if (supply === null || locked === null) return "unknown";
  if (supply === 0n) return "none";
  return locked >= supply ? "backed" : "short";
}

/** The ratio as "1.0000 : 1" (4 decimals, rounded down), "-" when unknown or nothing is issued. */
export function fmtRatio(r: bigint | null): string {
  if (r === null) return DASH;
  const whole = r / 1_000_000n, frac = (r % 1_000_000n) / 100n;
  return `${whole.toString()}.${frac.toString().padStart(4, "0")} : 1`;
}

const raw = (v: string | null): bigint | null => (v !== null && /^\d{1,80}$/.test(v) ? BigInt(v) : null);

/** One row as the page prints it. */
export function backingView(r: BackingRow) {
  const supply = raw(r.supply), locked = raw(r.locked);
  const ratio = backingRatio(supply, locked);
  return {
    supply: supply === null ? DASH : fmtWei(supply, r.decimals, r.symbol),
    locked: locked === null ? DASH : fmtWei(locked, r.decimals, r.ticker),
    ratio: fmtRatio(ratio),
    status: backingStatus(supply, locked),
  };
}

export const STATUS_WORDS: Record<BackingStatus, string> = {
  backed: "Fully backed",
  short: "Under 1:1 (the watchdog pauses sales)",
  none: "None issued yet",
  unknown: "-",
};
