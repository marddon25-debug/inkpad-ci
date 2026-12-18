// Operations wallets (owner 2026-11-02: "show me wallets that have to be refilled ... and send me notifications"):
// the pure math behind the /owner panel and its alerts. No I/O, so scripts/ops-wallets.test.mjs runs it directly.
//
// Burn is MEASURED, not guessed: the server keeps an hourly [time, balance, nonce] snapshot per wallet and chain.
// Gas spent over a window = the sum of the balance DROPS between consecutive snapshots (a refill is a rise and is
// ignored); operations = the nonce delta. Days left = balance / daily burn, operations left = balance / cost per op.

/** [ms, balance in the chain's smallest unit (decimal string), nonce or null] */
export type Snapshot = [number, string, number | null];

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** Snapshots older than this are dropped (the 7-day window plus a day of slack). */
export const KEEP_MS = 8 * DAY;
/** At most one snapshot per wallet+chain per this interval (several servers poll). */
export const SNAPSHOT_EVERY_MS = HOUR;
/** Low when fewer days than this are left at the measured burn, even above the floor. */
export const LOW_DAYS = 3;
/** A refill tops up to this many days of measured burn (or the wallet's fixed target, whichever is more). */
export const REFILL_DAYS = 14;

/** Add `snap` if the last one is at least SNAPSHOT_EVERY_MS old; drop anything past KEEP_MS. Returns a new array. */
export function addSnapshot(history: readonly Snapshot[], snap: Snapshot): Snapshot[] {
  const kept = history.filter((s) => snap[0] - s[0] <= KEEP_MS && s[0] <= snap[0]);
  const last = kept[kept.length - 1];
  if (last && snap[0] - last[0] < SNAPSHOT_EVERY_MS) return kept;
  return [...kept, snap];
}

export interface Burn {
  /** smallest units spent in the last 24 h / 7 d (null = not enough history yet) */
  spent24h: bigint | null;
  spent7d: bigint | null;
  ops24h: number | null;
  ops7d: number | null;
  /** how much history the 7-day figure actually covers, ms */
  coveredMs: number;
}

/** Spend and operations over the last 24 h and 7 d, counting the live reading as the newest point. */
export function burnOf(history: readonly Snapshot[], now: Snapshot): Burn {
  const pts = [...history.filter((s) => s[0] < now[0]), now].sort((a, b) => a[0] - b[0]);
  const win = (ms: number) => {
    const from = now[0] - ms;
    const inWin = pts.filter((s) => s[0] >= from);
    if (inWin.length < 2) return { spent: null as bigint | null, ops: null as number | null };
    let spent = 0n;
    for (let i = 1; i < inWin.length; i++) {
      const d = BigInt(inWin[i - 1][1]) - BigInt(inWin[i][1]);
      if (d > 0n) spent += d;
    }
    const n0 = inWin[0][2], n1 = inWin[inWin.length - 1][2];
    return { spent, ops: n0 !== null && n1 !== null && n1 >= n0 ? n1 - n0 : null };
  };
  const d1 = win(DAY), d7 = win(7 * DAY);
  return { spent24h: d1.spent, spent7d: d7.spent, ops24h: d1.ops, ops7d: d7.ops, coveredMs: pts.length > 1 ? now[0] - pts[0][0] : 0 };
}

export interface Policy {
  /** below this balance the wallet needs a refill, whatever the burn */
  floor: bigint;
  /** a refill brings the balance up to at least this */
  target: bigint;
}

export interface Assessment {
  /** smallest units per day at the measured burn (null = no measured burn yet) */
  dailyBurn: bigint | null;
  daysLeft: number | null;
  /** smallest units per operation (null = no operations measured) */
  perOp: bigint | null;
  opsLeft: number | null;
  low: boolean;
  /** how much to send now (smallest units), null when no refill is needed */
  refill: bigint | null;
}

/** Days-left, ops-left, the REFILL decision and the exact top-up. Burn from the 7-day window when it covers at least
 *  a day, else the last 24 h; the daily rate is scaled by the time the window really covers. */
export function assess(balance: bigint, burn: Burn, p: Policy): Assessment {
  const covered = Math.min(burn.coveredMs, 7 * DAY);
  let dailyBurn: bigint | null = null;
  if (burn.spent7d !== null && covered >= DAY) dailyBurn = (burn.spent7d * BigInt(DAY)) / BigInt(Math.max(1, covered));
  else if (burn.spent24h !== null && covered >= HOUR) dailyBurn = (burn.spent24h * BigInt(DAY)) / BigInt(Math.max(1, Math.min(covered, DAY)));
  if (dailyBurn !== null && dailyBurn <= 0n) dailyBurn = null;
  const daysLeft = dailyBurn ? Number((balance * 1000n) / dailyBurn) / 1000 : null;
  const ops = burn.ops7d ?? burn.ops24h;
  const spent = burn.ops7d !== null ? burn.spent7d : burn.spent24h;
  const perOp = ops && ops > 0 && spent !== null && spent > 0n ? spent / BigInt(ops) : null;
  const opsLeft = perOp ? Number(balance / perOp) : null;
  const low = balance < p.floor || (daysLeft !== null && daysLeft < LOW_DAYS);
  let refill: bigint | null = null;
  if (low) {
    const want = dailyBurn && dailyBurn * BigInt(REFILL_DAYS) > p.target ? dailyBurn * BigInt(REFILL_DAYS) : p.target;
    refill = want > balance ? want - balance : null;
  }
  return { dailyBurn, daysLeft, perOp, opsLeft, low, refill };
}

/** Round a top-up UP to `step` smallest units so the number to send is a clean one (never below what is needed). */
export function roundUp(v: bigint, step: bigint): bigint {
  return step > 0n ? ((v + step - 1n) / step) * step : v;
}

/** One alert per crossing: given the ids low now and the stored "already alerted" map, which to notify and the next map.
 *  A wallet back above its line leaves the map, so its next crossing alerts again. `unread`: ids whose balance did not
 *  read this time. */
export function crossings(lowNow: ReadonlySet<string>, alerted: Readonly<Record<string, number>>, now: number, unread: ReadonlySet<string> = new Set()): { notify: string[]; next: Record<string, number> } {
  const next: Record<string, number> = {};
  const notify: string[] = [];
  // a reading that failed says nothing: keep its state, or an RPC blip would re-alert on the next good read
  for (const id of unread) if (alerted[id]) next[id] = alerted[id];
  for (const id of lowNow) {
    if (alerted[id]) next[id] = alerted[id];
    else { next[id] = now; notify.push(id); }
  }
  return { notify, next };
}
