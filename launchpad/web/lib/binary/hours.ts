// Market hours from a Pyth feed's `schedule` string. Same logic as
// pushapp/binary-markets/keeper/hours.mjs (the keeper is the one that enforces hours on chain; the
// page only uses this to label a market open or closed). scripts/binary-markets.test.mjs checks
// the two files agree.
//
//   "America/New_York;0930-1600,...,C,C;1126/C,1127/0930-1300"
//    timezone         ; Monday..Sunday (O = all day, C = closed, HHMM-HHMM) ; MMDD/hours

export interface ParsedSchedule { tz: string; week: number[][][]; special: Map<string, number[][]>; alwaysOpen: boolean }
export interface Session { start: number; end: number }

const DAY = 86_400;

function parseRanges(text: string): number[][] {
  const t = text.trim();
  if (t === "O") return [[0, 1440]];
  if (t === "C" || t === "") return [];
  return t.split("&").map((part) => {
    const m = /^(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(part.trim());
    if (!m) throw new SyntaxError(`bad schedule range: ${JSON.stringify(part)}`);
    const start = Number(m[1]) * 60 + Number(m[2]);
    const end = Number(m[3]) * 60 + Number(m[4]);
    if (start >= end || end > 1440) throw new RangeError(`bad schedule range: ${part}`);
    return [start, end];
  });
}

export function parseSchedule(schedule: string): ParsedSchedule {
  const [tz, week = "", holidays = ""] = String(schedule).split(";");
  const days = week.split(",");
  if (!tz || days.length !== 7) throw new SyntaxError(`bad schedule: ${JSON.stringify(schedule)}`);
  // throws on an unknown timezone
  new Intl.DateTimeFormat("en-US", { timeZone: tz });
  const special = new Map<string, number[][]>();
  for (const entry of holidays.split(",")) {
    if (!entry.trim()) continue;
    const [mmdd, hours] = entry.split("/");
    if (!/^\d{4}$/.test(mmdd) || hours === undefined) throw new SyntaxError(`bad holiday: ${JSON.stringify(entry)}`);
    special.set(mmdd, parseRanges(hours));
  }
  return { tz, week: days.map(parseRanges), special, alwaysOpen: days.every((d) => d.trim() === "O") && special.size === 0 };
}

const WEEKDAY: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const fmtCache = new Map<string, Intl.DateTimeFormat>();

/** Wall-clock parts of `ts` in `tz`. */
export function localParts(ts: number, tz: string): { weekday: number; mmdd: string; secondsIntoDay: number } {
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    fmtCache.set(tz, fmt);
  }
  const p: Record<string, string> = Object.fromEntries(fmt.formatToParts(new Date(ts * 1000)).map((x) => [x.type, x.value]));
  return {
    weekday: WEEKDAY[p.weekday],
    mmdd: `${p.month}${p.day}`,
    secondsIntoDay: Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second),
  };
}

/** The ranges of the local day that contains `ts`, as unix seconds [[start, end], ...]. */
export function sessionsOfDay(parsed: ParsedSchedule, ts: number): number[][] {
  const lp = localParts(ts, parsed.tz);
  // Local midnight. Exact unless a DST switch happened earlier the same day (02:00 on a Sunday
  // in the US: a day every US cash market is closed anyway).
  const midnight = ts - lp.secondsIntoDay;
  const ranges = parsed.special.get(lp.mmdd) ?? parsed.week[lp.weekday];
  return ranges.map(([a, b]) => [midnight + a * 60, midnight + b * 60]);
}

/** The session containing `ts`, or the next one later the same local day, or null. */
export function sessionAt(parsed: ParsedSchedule, ts: number): Session | null {
  for (const [start, end] of sessionsOfDay(parsed, ts)) {
    if (ts < end) return { start, end };
  }
  return null;
}

export function isOpen(parsed: ParsedSchedule, ts: number): boolean {
  return sessionsOfDay(parsed, ts).some(([a, b]) => ts >= a && ts < b);
}

/** Start of the next session at or after `ts`, looking up to 10 days ahead; null if none. */
export function nextOpen(parsed: ParsedSchedule, ts: number): number | null {
  for (let i = 0, t = ts; i < 10; i++) {
    for (const [start, end] of sessionsOfDay(parsed, t)) {
      if (ts < end) return Math.max(start, ts);
    }
    t = t - localParts(t, parsed.tz).secondsIntoDay + DAY + 3 * 3600; // 03:00 next local day, DST-safe
  }
  return null;
}
