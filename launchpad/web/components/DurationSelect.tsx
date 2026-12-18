"use client";
// ONE dropdown for every lock / vesting time: a native <select> (phones get their own picker,
// screen readers get a labelled control) with "Custom" revealing the page's date, datetime or
// day-count field. Maths in lib/duration.ts; each page passes its own contract minimum.
import { useId, type ReactNode } from "react";
import {
  durationLabel, durationOptions, durationProblem, fmtUnlockDay, fmtUnlockLocal, optionValue, resolveDuration, valueFromOption,
  type DurationRules, type DurationValue, type Resolved,
} from "@/lib/duration";

export interface DurationSelectProps extends DurationRules {
  value: DurationValue;
  onChange: (v: DurationValue) => void;
  /** Accessible name of the select (the visible label is the page's own). */
  label: string;
  id?: string;
  /** What presets count from; default now. */
  baseSec?: number;
  presetAt?: "exact" | "utc-midnight";
  /** The line under the select: "unlock" = "Unlocks 6 Mar 2027", "length" = "90 days",
   *  a function for page wording, or false for none. */
  summary?: "unlock" | "length" | false | ((r: Resolved) => ReactNode);
  /** Word before the date in "unlock" summaries. */
  unlockWord?: string;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
}

export function DurationSelect(p: DurationSelectProps) {
  const auto = useId();
  const id = p.id ?? auto;
  const base = p.baseSec ?? Math.floor(Date.now() / 1000);
  const rules: DurationRules = { presets: p.presets, minDays: p.minDays, maxDays: p.maxDays, allowNone: p.allowNone, forever: p.forever, custom: p.custom ?? false };
  const opts = durationOptions(rules);
  const resolveOpts = { baseSec: base, presetAt: p.presetAt };
  const r = resolveDuration(p.value, resolveOpts);
  const problem = durationProblem(p.value, rules, resolveOpts);
  const sel = optionValue(p.value);
  const size = p.compact ? "py-1.5 text-xs" : "";
  const custom = p.value.kind.startsWith("custom");

  let line: ReactNode = null;
  if (!problem && p.summary !== false) {
    if (typeof p.summary === "function") line = p.summary(r);
    else if (r.forever) line = "Locked forever. It can never be withdrawn.";
    else if ((p.summary ?? "unlock") === "unlock") {
      // A day-only unlock (UTC midnight) reads as a UTC day; an exact time in the viewer's clock.
      const day = p.value.kind === "custom-date" || (p.value.kind !== "custom-datetime" && p.presetAt === "utc-midnight");
      line = `${p.unlockWord ?? "Unlocks"} ${day ? `${fmtUnlockDay(r.unlockAt)} (UTC)` : fmtUnlockLocal(r.unlockAt)}`;
    } else if (Number.isFinite(r.days) && r.days !== 0) line = `${Math.round(r.days * 100) / 100} day${r.days === 1 ? "" : "s"}`;
  }

  return (
    <div className={`min-w-0 space-y-1.5 ${p.className ?? ""}`}>
      <select
        id={id}
        className={`input ${size}`}
        aria-label={p.label}
        value={opts.some((o) => o.value === sel) ? sel : "other"}
        disabled={p.disabled}
        onChange={(e) => p.onChange(valueFromOption(e.target.value, p.value, p.custom ?? false, base))}
      >
        {/* A stored value outside the list (an old draft) still shows as what it is. */}
        {!opts.some((o) => o.value === sel) && <option value="other" disabled>{p.value.kind === "preset" ? durationLabel(p.value.days) : "Custom"}</option>}
        {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {custom && p.value.kind === "custom-date" && (
        <input type="date" className={`input font-mono ${size}`} aria-label={`${p.label}, custom date`} value={p.value.date}
          disabled={p.disabled} onChange={(e) => p.onChange({ kind: "custom-date", date: e.target.value })} />
      )}
      {custom && p.value.kind === "custom-datetime" && (
        <input type="datetime-local" className={`input font-mono ${size}`} aria-label={`${p.label}, custom date and time`} value={p.value.datetime}
          disabled={p.disabled} onChange={(e) => p.onChange({ kind: "custom-datetime", datetime: e.target.value })} />
      )}
      {custom && p.value.kind === "custom-days" && (
        <div className="flex items-center gap-2">
          <input className={`input font-mono ${size}`} inputMode="numeric" aria-label={`${p.label}, days`} value={p.value.days}
            disabled={p.disabled} onChange={(e) => p.onChange({ kind: "custom-days", days: e.target.value.replace(/[^0-9]/g, "") })} />
          <span className="shrink-0 text-[12px] text-mut">days</span>
        </div>
      )}
      {problem ? <p className="text-[11px] text-danger" role="alert">{problem}</p> : line ? <p className="text-[11px] text-mut">{line}</p> : null}
    </div>
  );
}
