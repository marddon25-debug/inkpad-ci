// THE WEEKLY REFERRAL RACE, the pure rules (tested: scripts/sn-referral-race.test.mjs). Each week the three referrers
// who brought the most people to STARKPad win a prize paid in $STARKPAD (owner 2026-12-15: "doesn't need to trade, all
// about spreading word... the most who referred people to our dapp... collect value, it will be considered as a
// bonus"). One point per Starknet wallet that joined through the link that week (one signature, no trade needed); one
// bonus point per dollar the link earned that week (its 20% of friends' fees, read from receipts), never more bonus
// than join points, so trading can at most double a score and never replaces bringing people. This file imports nothing.

/** Weeks end Sunday 20:00 UTC. The Unix epoch is a Thursday 00:00, so the first boundary is 3 days 20 hours in. */
export const RACE_WEEK_MS = 7 * 86_400_000;
export const RACE_OFFSET_MS = 3 * 86_400_000 + 20 * 3_600_000;
/** Prize in dollars of $STARKPAD for 1st, 2nd, 3rd. */
export const RACE_PRIZES_USD = [250, 150, 100] as const;
export const RACE_TOTAL_USD = RACE_PRIZES_USD.reduce((a, b) => a + b, 0);
/** How many finished weeks the ledger keeps. */
export const RACE_KEEP_WEEKS = 8;

export const raceWeek = (ms: number): number => Math.floor((ms - RACE_OFFSET_MS) / RACE_WEEK_MS);
export const raceWeekStart = (week: number): number => week * RACE_WEEK_MS + RACE_OFFSET_MS;
export const raceWeekEnd = (week: number): number => raceWeekStart(week + 1);

export interface RaceEntry { code: string; joined: number; usd: number }
export interface RaceRow extends RaceEntry { bonus: number; points: number; rank: number; prizeUsd: number }

/** Bonus points: one per whole dollar earned, capped at the join points. Bad numbers read as 0. */
export const raceBonus = (joined: number, usd: number): number => (joined > 0 && usd > 0 && Number.isFinite(usd) ? Math.min(Math.floor(joined), Math.floor(usd)) : 0);
export const racePoints = (joined: number, usd: number): number => (joined > 0 ? Math.floor(joined) + raceBonus(joined, usd) : 0);

/** Ranked rows: every referrer with at least one join, by points; ties by more joins, then by more dollars, then by
 *  code (so the order is stable). The first three carry a prize. */
export function rankRace(entries: RaceEntry[]): RaceRow[] {
  const usd = (e: RaceEntry) => (Number.isFinite(e.usd) && e.usd > 0 ? e.usd : 0);
  return entries
    .filter((e) => e.joined >= 1)
    .map((e) => ({ ...e, usd: usd(e), bonus: raceBonus(e.joined, e.usd), points: racePoints(e.joined, e.usd) }))
    .sort((a, b) => b.points - a.points || b.joined - a.joined || b.usd - a.usd || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map((e, i) => ({ ...e, rank: i + 1, prizeUsd: RACE_PRIZES_USD[i] ?? 0 }));
}

/** A referral code as the public board shows it: never the whole address. */
export const raceCodeLabel = (code: string): string => (code.length > 12 ? `${code.slice(0, 6)}…${code.slice(-4)}` : code);

/** "2 d 5 h", "5 h 12 m", "12 m" until `end`; "ended" once past. */
export function raceCountdown(end: number, now: number): string {
  const s = Math.floor((end - now) / 1000);
  if (!(s > 0)) return "ended";
  const d = Math.floor(s / 86_400), h = Math.floor((s % 86_400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d} d ${h} h` : h > 0 ? `${h} h ${m} m` : `${Math.max(1, m)} m`;
}
