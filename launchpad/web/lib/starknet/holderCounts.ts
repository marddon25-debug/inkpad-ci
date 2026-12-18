// HOLDER COUNTS (owner 2026-12-12: "add me new places of new holders or fully exited investors and their numbers.. like
// how many investors left that are not flagged .. and how many exited"). Pure counts over the Holder book's rows, no
// new read. "Flagged" = anything that is not an ordinary outside investor: our desk wallets, STARKPad's platform /
// owner wallets, insiders (DEV / linked), launch-allocation-only wallets, received-only wallets, pools and contracts.
import type { HolderRow } from "./holderPnl";

export interface HolderCounts {
  /** wallets holding now (pools / contracts excluded) */
  holdersNow: number;
  /** of those, ordinary investors: bought, and not ours / platform / insider / allocation-only / received-only */
  unflaggedNow: number;
  /** holding now and whose hold started in the window */
  new24h: number;
  new7d: number;
  /** traded and hold none now */
  exited: number;
  /** of those, ordinary investors */
  exitedUnflagged: number;
  /** exited in the window (last trade inside it) */
  exited24h: number;
  /** sold out and came back */
  reentered: number;
  /** pump.fun Starknet accounts holding now, and those that exited */
  pumpNow: number;
  pumpExited: number;
}

/** DIAMOND HANDS (owner 2026-12-12: "highlight diamond hands that are not our wallets"): an ordinary outside investor
 *  (not flagged: not ours, platform, DEV / linked, allocation-only or received-only, nor the creator) that bought, has
 *  never sold, and still holds. */
export function isDiamondHand(r: HolderRow, o: { key: (a: string) => string; mine: ReadonlySet<string>; insiders: ReadonlySet<string>; creator?: string | null }): boolean {
  if (isFlagged(r, o)) return false;
  if (o.creator && o.key(o.creator) === o.key(r.address)) return false;
  return !r.exited && r.balance > 0 && r.bought > 0 && r.buys > 0 && r.sells === 0 && !(r.sold > 0);
}

export function isFlagged(r: HolderRow, o: { key: (a: string) => string; mine: ReadonlySet<string>; insiders: ReadonlySet<string> }): boolean {
  const k = o.key(r.address);
  if (r.kind !== "wallet") return true;
  if (r.platform || o.mine.has(k) || o.insiders.has(k)) return true;
  if (r.receivedOnly) return true; // allocation-only or airdropped / transferred-in, never bought
  return false;
}

export function holderCounts(rows: readonly HolderRow[], o: { key: (a: string) => string; mine: ReadonlySet<string>; insiders: ReadonlySet<string>; nowSec: number }): HolderCounts {
  const c: HolderCounts = { holdersNow: 0, unflaggedNow: 0, new24h: 0, new7d: 0, exited: 0, exitedUnflagged: 0, exited24h: 0, reentered: 0, pumpNow: 0, pumpExited: 0 };
  const seen = new Set<string>();
  for (const r of rows) {
    const k = o.key(r.address);
    if (seen.has(k)) continue; // one wallet counts once
    seen.add(k);
    if (r.kind !== "wallet") continue;
    const flagged = isFlagged(r, o);
    if (r.reentries > 0) c.reentered++;
    if (r.exited || !(r.balance > 0)) {
      if (!r.buys && !r.sells) continue; // never traded: not an investor
      c.exited++;
      if (r.pumpFun) c.pumpExited++;
      if (!flagged) c.exitedUnflagged++;
      if (r.lastTrade !== null && o.nowSec - r.lastTrade <= 86_400) c.exited24h++;
      continue;
    }
    c.holdersNow++;
    if (r.pumpFun) c.pumpNow++;
    if (!flagged) c.unflaggedNow++;
    if (r.since !== null) {
      const age = o.nowSec - r.since;
      if (age <= 86_400) c.new24h++;
      if (age <= 7 * 86_400) c.new7d++;
    }
  }
  return c;
}
