// Duration picker maths (components/ui/DurationSelect.tsx). Pure, so it is tested on its own
// (scripts/duration.test.mjs). ONLY HOW A TIME IS PICKED lives here: every page keeps its own
// contract rules (minimums, maximums, fees) and passes them in as `minDays` / `maxDays`.

export const DAY = 86_400;

/** The standard list: 1 week, 1 month, 3 months, 6 months, 1 year, 2 years. A "month" is 30
 *  days and a "year" 365, the same day counts the pages used before the dropdown. */
export const DEFAULT_PRESETS: readonly number[] = [7, 30, 90, 180, 365, 730];

/** Cliffs are usually short: "None" (allowNone) plus these. */
export const CLIFF_PRESETS: readonly number[] = [7, 14, 30, 90, 180, 365];

/** Gaps between vesting tranches. */
export const TRANCHE_PRESETS: readonly number[] = [1, 7, 14, 30, 60, 90];

const NAMED: Record<number, string> = {
  1: "1 day", 7: "1 week", 14: "2 weeks", 30: "1 month", 60: "2 months", 90: "3 months", 180: "6 months",
  365: "1 year", 730: "2 years", 1095: "3 years", 1825: "5 years",
};

/** "1 week", "3 months", or "45 days" for a count with no friendly name. 0 is "None". */
export function durationLabel(days: number): string {
  if (days === 0) return "None";
  return NAMED[days] ?? `${days} day${days === 1 ? "" : "s"}`;
}

/** What the dropdown holds. `custom-date` is a yyyy-mm-dd day (UTC midnight, as the lock page
 *  always read it); `custom-datetime` is a local wall-clock datetime-local value; `custom-days`
 *  is the typed count, kept as text so a half-typed field is not rewritten under the cursor. */
export type DurationValue =
  | { kind: "preset"; days: number }
  | { kind: "forever" }
  | { kind: "custom-date"; date: string }
  | { kind: "custom-datetime"; datetime: string }
  | { kind: "custom-days"; days: string };

export type CustomMode = "date" | "datetime" | "days" | false;

export interface DurationRules {
  presets?: readonly number[];
  /** Hide presets below this, and refuse a custom value below it. */
  minDays?: number;
  /** Hide presets above this, and refuse a custom value above it. */
  maxDays?: number;
  /** Offer "None" (0 days) as the first option, e.g. a vesting cliff. */
  allowNone?: boolean;
  /** Offer "Forever" (only where the contract has a forever lock). */
  forever?: boolean;
  custom?: CustomMode;
}

export interface DurationOption { value: string; label: string }

/** The <option>s, in order, minimums and maximums applied (options outside them are hidden). */
export function durationOptions(r: DurationRules): DurationOption[] {
  const min = r.minDays ?? 0, max = r.maxDays ?? Infinity;
  const out: DurationOption[] = [];
  if (r.allowNone && min <= 0) out.push({ value: "d0", label: "None" });
  for (const d of r.presets ?? DEFAULT_PRESETS) if (d > 0 && d >= min && d <= max) out.push({ value: `d${d}`, label: durationLabel(d) });
  if (r.forever) out.push({ value: "forever", label: "Forever" });
  if (r.custom) out.push({ value: "custom", label: r.custom === "days" ? "Custom (days)" : "Custom date" });
  return out;
}

/** The <select> value for a DurationValue. */
export function optionValue(v: DurationValue): string {
  if (v.kind === "preset") return `d${v.days}`;
  if (v.kind === "forever") return "forever";
  return "custom";
}

/** yyyy-mm-dd of a unix second, in UTC. */
export function isoDay(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10);
}

/** datetime-local text (local wall clock, minutes) of a unix second. */
export function localDatetime(sec: number): string {
  const d = new Date(sec * 1000);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** UTC midnight of a yyyy-mm-dd, in unix seconds; 0 if it does not parse. Exactly the lock
 *  page's old `Date.parse(`${date}T00:00:00Z`)`. */
export function utcMidnight(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 0;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/** The first UTC midnight at or after `base + days`: a "1 week" lock on a date-only contract
 *  argument is never shorter than a week. */
export function presetUnlockDay(baseSec: number, days: number): string {
  const target = baseSec + days * DAY;
  const day = isoDay(target);
  return utcMidnight(day) >= target ? day : isoDay(target + DAY);
}

/** Switching the dropdown: the value for a <select> value, carrying a sensible starting point
 *  into the custom field (the preset that was showing) so it never opens blank. */
export function valueFromOption(opt: string, prev: DurationValue, custom: CustomMode, baseSec: number): DurationValue {
  if (opt === "forever") return { kind: "forever" };
  if (opt.startsWith("d")) return { kind: "preset", days: Number(opt.slice(1)) };
  const days = prev.kind === "preset" ? prev.days : prev.kind === "custom-days" ? Number(prev.days) || 90 : 90;
  if (custom === "date") return prev.kind === "custom-date" ? prev : { kind: "custom-date", date: presetUnlockDay(baseSec, days) };
  if (custom === "datetime") return prev.kind === "custom-datetime" ? prev : { kind: "custom-datetime", datetime: localDatetime(baseSec + days * DAY) };
  return prev.kind === "custom-days" ? prev : { kind: "custom-days", days: String(days) };
}

/** A stored day count back into the dropdown: its preset if it has one, else a custom count. */
export function valueFromDays(days: number, r: Pick<DurationRules, "presets" | "allowNone" | "minDays" | "maxDays">): DurationValue {
  const listed = durationOptions({ ...r, custom: "days" }).some((o) => o.value === `d${days}`);
  return listed ? { kind: "preset", days } : { kind: "custom-days", days: Number.isFinite(days) ? String(days) : "" };
}

export interface Resolved {
  forever: boolean;
  /** Length in whole days for preset / custom-days (can be fractional for dates); NaN if unknown. */
  days: number;
  /** Length in seconds (Math.round(days * DAY) for day counts); NaN if unknown or forever. */
  seconds: number;
  /** Absolute unlock in unix seconds, measured from `baseSec`; 0 if unknown or forever. */
  unlockAt: number;
}

export interface ResolveOpts {
  /** What a preset counts from (now, or a lock's current end for an extension). */
  baseSec: number;
  /** "utc-midnight": presets land on the next UTC midnight (date-only contract args);
   *  "exact": base + days * 86400. */
  presetAt?: "exact" | "utc-midnight";
}

/** Turn a picked value into days / seconds / an unlock time. */
export function resolveDuration(v: DurationValue, o: ResolveOpts): Resolved {
  const none: Resolved = { forever: false, days: NaN, seconds: NaN, unlockAt: 0 };
  if (v.kind === "forever") return { forever: true, days: Infinity, seconds: NaN, unlockAt: 0 };
  if (v.kind === "preset" || v.kind === "custom-days") {
    const raw = v.kind === "preset" ? v.days : v.days.trim();
    const days = typeof raw === "number" ? raw : /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isFinite(days) || days < 0) return none;
    const seconds = Math.round(days * DAY);
    const unlockAt = o.presetAt === "utc-midnight" ? utcMidnight(presetUnlockDay(o.baseSec, days)) : o.baseSec + seconds;
    return { forever: false, days, seconds, unlockAt };
  }
  const unlockAt = v.kind === "custom-date" ? utcMidnight(v.date) : (() => {
    const ms = new Date(v.datetime).getTime();
    return v.datetime && Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  })();
  if (!unlockAt) return none;
  const seconds = unlockAt - o.baseSec;
  return { forever: false, days: seconds / DAY, seconds, unlockAt };
}

/** A plain sentence for a value outside the page's rules, or "" when it is fine. */
export function durationProblem(v: DurationValue, r: DurationRules, o: ResolveOpts): string {
  const res = resolveDuration(v, o);
  if (res.forever) return "";
  if (!Number.isFinite(res.days)) return v.kind === "custom-days" ? "Enter a number of days." : "Pick a date.";
  if (v.kind !== "custom-days" && v.kind !== "preset" && res.unlockAt <= o.baseSec) return "The date has to be in the future.";
  if (r.minDays != null && res.days < r.minDays) return `At least ${durationLabel(r.minDays)}.`;
  if (r.maxDays != null && res.days > r.maxDays) return `At most ${durationLabel(r.maxDays)}.`;
  if (!r.allowNone && res.days <= 0) return "Pick a time above zero.";
  return "";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "6 Mar 2027" in UTC (the timezone the contract compares against), "-" if unknown. */
export function fmtUnlockDay(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "-";
  const d = new Date(sec * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "6 Mar 2027, 14:05" in the viewer's own clock, for datetime pickers. */
export function fmtUnlockLocal(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "-";
  const d = new Date(sec * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The day count as the text the old typed fields held ("" when unknown), so a page's existing
 *  `Number(cliff) * DAY` maths and checks are unchanged. */
export function daysText(v: DurationValue): string {
  if (v.kind === "preset") return String(v.days);
  if (v.kind === "custom-days") return v.days.trim();
  return "";
}
