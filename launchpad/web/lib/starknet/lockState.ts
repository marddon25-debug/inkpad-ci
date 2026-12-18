// Is a STARKPad launch's liquidity EFFECTIVELY locked? (live-contract audit H-1, 2026-12-07). Pure, client-safe.
//
// Locker v4/v5 `register` only checks that the position holds >= 79.9% of the supply, not where its range sits: a
// creator could lock 80% in a dead range far above the price and keep a small unlocked position at the price (fork:
// a 20,000 STRK buy, the creator pulled back 19,960). Fee-locker launches (bounds forced from the opening price, no
// other LP) and taxed pools on STARKPad's tax-pool extension (one position, minted in the launch) can't be built so.
// Every other launch is "locked" only when its locked range is the launch's own range (opening tick to the end) or,
// failing that, contains the pool's current tick. Unreadable = "unknown": shown "-", never claimed locked.
import { MAX_TICK } from "./constants";

export type LpLock = "locked" | "not-effective" | "unknown";

/** Ekubo Positions keeps 20% of every fee collection (audit I-1): what a "pending fees" reading from
 *  `get_token_info` actually pays. Exact bigint math. (Fee-locker / Core positions are paid in full.) */
export const ekuboPayable = (gross: bigint): bigint => (gross * 8n) / 10n;

/** true when the pool's shape already guarantees the lock (no range check needed). */
export function lockByConstruction(l: { feeLocker?: boolean; pool: { extension: string } }, taxPools: readonly string[]): boolean {
  if (l.feeLocker) return true;
  const ext = BigInt(l.pool.extension || "0x0");
  return ext !== 0n && taxPools.some((t) => BigInt(t) === ext);
}

/** The verdict for a range-checked launch. `tick`: the pool's current tick. */
export function lockVerdict(b: { lower: number; upper: number; tick: number; initialTick: number; tickSpacing: number; tokenIs0: boolean }): Exclude<LpLock, "unknown"> {
  const maxT = Math.floor(MAX_TICK / b.tickSpacing) * b.tickSpacing;
  const [cl, cu] = b.tokenIs0 ? [b.initialTick, maxT] : [-maxT, b.initialTick];
  if (b.lower === cl && b.upper === cu) return "locked"; // the launch's own single-sided range
  return b.lower <= b.tick && b.tick < b.upper ? "locked" : "not-effective";
}

/** The board / token page label: null = locked (the usual "LP locked" copy). */
export const lockLabel = (lock: LpLock | null | undefined): string | null => (lock === "not-effective" ? "Not effectively locked" : lock === "unknown" ? "-" : null);
