"use client";
// STARKPad launcher: the one-tap launch style row and the review step before the wallet opens (both launch modes).
// The figures and warnings come from lib/starknet/launcherFlow.ts (pure, tested); this file only lays them out with the
// launch form's own look (coral accent, white/[0.08] borders, rounded-xl), mobile first, motion only when allowed.
import { useEffect, useRef } from "react";
import clsx from "clsx";
import { STYLE_COPY, timelinePoints, type LaunchStyle, type ReviewModel, type Timed } from "@/lib/starknet/launcherFlow";

/** The launch style row ("Standard", "With tax", "Fair launch"): only the styles the live path supports. */
export function LaunchStylePicker({ styles, value, onPick, id }: { styles: readonly LaunchStyle[]; value: LaunchStyle | "custom"; onPick: (s: LaunchStyle) => void; id: string }) {
  if (!styles.length) return null;
  return (
    <section aria-labelledby={`${id}-style`} data-launch-style>
      <div className="mb-2 flex items-baseline gap-2">
        <h3 id={`${id}-style`} className="text-[13.5px] font-semibold text-fg">Launch style</h3>
        {value === "custom" && <span className="ml-auto text-[11px] text-mut">Custom settings below</span>}
      </div>
      <div className={clsx("grid gap-2", styles.length === 3 ? "grid-cols-3" : "grid-cols-2")} role="radiogroup" aria-labelledby={`${id}-style`}>
        {styles.map((s) => (
          <button key={s} type="button" role="radio" aria-checked={value === s} onClick={() => onPick(s)}
            className={clsx("rounded-xl border px-2.5 py-2.5 text-left motion-safe:transition-[border-color,background-color] motion-safe:duration-150 sm:px-3", value === s ? "border-[#EC796B]/60 bg-[#EC796B]/10" : "border-white/[0.08] hover:border-white/20")}>
            <span className={clsx("block text-[13px] font-bold sm:text-sm", value === s ? "text-[#EC796B]" : "text-fg")}>{STYLE_COPY[s].name}</span>
            <span className="block text-[11px] leading-snug text-mut">{STYLE_COPY[s].hint}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** A falling rate over its window (anti-snipe premium or tax): the contracts' straight line from the open to 0. */
export function TaxTimeline({ t, label }: { t: Timed; label: string }) {
  const pts = timelinePoints(t);
  if (!pts.length) return null;
  const W = 300, H = 64, P = 4;
  const x = (s: number) => P + (s / t.secs) * (W - 2 * P);
  const y = (b: number) => P + (1 - b / t.bps) * (H - 2 * P - 12);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.bps).toFixed(1)}`).join("");
  const mins = t.secs % 60 === 0 ? `${t.secs / 60} min` : `${t.secs} s`;
  const pct = `${Number((t.bps / 100).toFixed(2))}%`;
  return (
    <figure className="rounded-lg border border-white/[0.07] bg-white/[0.02] p-2" data-tax-timeline>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`${label}: ${pct} at the open, falling evenly to 0% after ${mins}`}>
        <path d={`${line}L${x(t.secs)},${H - P - 12}L${x(0)},${H - P - 12}Z`} fill="#EC796B" fillOpacity=".15" />
        <path d={line} fill="none" stroke="#EC796B" strokeWidth="2" />
        <text x={P} y={H - 2} fontSize="9" fill="currentColor" fillOpacity=".6">{pct} at the open</text>
        <text x={W - P} y={H - 2} fontSize="9" fill="currentColor" fillOpacity=".6" textAnchor="end">0% after {mins}</text>
      </svg>
      <figcaption className="sr-only">{label}</figcaption>
    </figure>
  );
}

/** The review step: what will be created, every fee and who gets it, bot protection, what it costs, and plain warnings
 *  for settings that look hostile to buyers (never blocking). Confirm opens the wallet; Back returns to the form. */
export function LaunchReview({ model, onBack, onConfirm, busy, confirmLabel }: { model: ReviewModel; onBack: () => void; onConfirm: () => void; busy: string; confirmLabel: string }) {
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => { head.current?.focus(); }, []);
  return (
    <section className="rounded-xl border border-[#EC796B]/30 bg-[#EC796B]/[0.04] p-3 motion-safe:transition-opacity" aria-labelledby="sp-review-title" data-launch-review>
      <h3 id="sp-review-title" ref={head} tabIndex={-1} className="text-[14px] font-semibold text-fg outline-none">Review your launch</h3>
      <p className="mt-0.5 text-[11.5px] text-mut">Nothing is sent until you confirm in your wallet. These settings are fixed once it lands.</p>
      <div className="mt-2 space-y-3">
        {model.sections.map((s) => (
          <div key={s.title}>
            <h4 className="text-[11px] font-semibold uppercase tracking-wide text-mut">{s.title}</h4>
            <dl className="mt-1 space-y-1 text-[12.5px]">
              {s.rows.map(([k, v]) => (
                <div key={k} className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-mut">{k}</dt>
                  <dd className="min-w-0 break-words text-right text-fg">{v}</dd>
                </div>
              ))}
            </dl>
            {s.title === "Bot protection" && model.timeline && <div className="mt-1.5"><TaxTimeline t={model.timeline} label="Anti-snipe" /></div>}
          </div>
        ))}
      </div>
      {model.warnings.length > 0 && (
        <ul className="mt-3 space-y-1 rounded-lg border border-warn/30 bg-warn/[0.06] p-2 text-[11.5px] text-warn" aria-label="Before you launch" data-launch-warnings>
          {model.warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      )}
      <div className="mt-3 grid grid-cols-[auto_1fr] gap-2">
        <button type="button" className="btn-ghost min-h-[52px] px-4" onClick={onBack} disabled={!!busy}>Back</button>
        <button type="button" className="min-h-[52px] w-full rounded-xl py-3 text-[15px] font-bold text-[#1a0b08] motion-safe:transition enabled:hover:brightness-110 disabled:opacity-40" style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }} disabled={!!busy} onClick={onConfirm} data-launch-confirm>
          {busy || confirmLabel}
        </button>
      </div>
    </section>
  );
}
