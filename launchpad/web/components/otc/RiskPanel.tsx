"use client";
// Risk score: a compact grade badge, and a breakdown that opens on demand. A check that did not run
// is "not checked" in grey, never a pass.
import { useState } from "react";
import clsx from "clsx";
import type { RiskCheck, RiskSummary } from "@/lib/otc/risk";
import { CaretDown } from "@/components/icons";

export interface RiskReportView {
  chain: string;
  address: string;
  kind: string;
  symbol: string | null;
  name: string | null;
  marketPriceUsd: number | null;
  checks: RiskCheck[];
  summary: RiskSummary;
  at: number;
}

const DOT: Record<RiskCheck["status"], string> = { ok: "bg-up", warn: "bg-warn", bad: "bg-danger", unknown: "bg-white/25" };
const WORD: Record<RiskCheck["status"], string> = { ok: "Pass", warn: "Warning", bad: "Risk", unknown: "Not checked" };
const GRADE: Record<string, string> = {
  A: "text-up border-up/30 bg-up/10",
  B: "text-up border-up/25 bg-up/[0.07]",
  C: "text-warn border-warn/30 bg-warn/10",
  D: "text-danger border-danger/30 bg-danger/10",
  F: "text-danger border-danger/40 bg-danger/15",
};

/** The grade in a pill: "B · 6/7". Shown in lists. */
export function RiskBadge({ s, className }: { s: RiskSummary; className?: string }) {
  return (
    <span
      title={s.verdict}
      className={clsx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold", s.grade ? GRADE[s.grade] : "border-white/10 bg-white/[0.04] text-mut", className)}
    >
      {s.grade ?? "?"}
      <span className="font-normal opacity-70">{s.ran}/{s.total}</span>
    </span>
  );
}

export function RiskLoading() {
  return <span className="inline-block h-5 w-12 animate-pulse rounded-full bg-white/[0.06]" aria-label="Checking risk" />;
}

/** Grade + one-line verdict, with the per-check breakdown behind a toggle. */
export function RiskPanel({ r, open: startOpen = false }: { r: RiskReportView; open?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const s = r.summary;
  const counts = { bad: s.bad, warn: s.warn, unknown: s.total - s.ran };
  return (
    <div className="rounded-xl border border-white/[0.08] bg-black/20">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
        <span className={clsx("grid h-9 w-9 shrink-0 place-items-center rounded-lg border font-display text-lg font-bold", s.grade ? GRADE[s.grade] : "border-white/10 text-mut")}>{s.grade ?? "?"}</span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold text-white">
            {s.score == null ? "Unverified" : `Risk score ${s.score}`}
            {r.symbol && <span className="ml-1.5 font-mono font-normal text-mut">{r.symbol}</span>}
          </span>
          <span className="flex flex-wrap gap-x-2 text-[11px] text-mut">
            <span>{s.ran}/{s.total} checks ran</span>
            {counts.bad > 0 && <span className="text-danger">{counts.bad} risk</span>}
            {counts.warn > 0 && <span className="text-warn">{counts.warn} warning</span>}
            {counts.unknown > 0 && <span>{counts.unknown} not checked</span>}
          </span>
        </span>
        <CaretDown size={14} className={clsx("shrink-0 text-mut transition", open && "rotate-180")} />
      </button>
      {open && (
        <div className="border-t border-white/[0.06] px-3 pb-2">
          <ul className="divide-y divide-white/[0.04]">
            {r.checks.map((c) => (
              <li key={c.key} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2.5 py-2">
                <span className={clsx("mt-1.5 h-2 w-2 rounded-full", DOT[c.status])} aria-label={WORD[c.status]} />
                <span className="min-w-0">
                  <span className="block text-[13px] text-white">{c.label}</span>
                  {c.status !== "ok" && <span className="block text-[11px] leading-snug text-mut">{c.detail}</span>}
                </span>
                <span className={clsx("max-w-[11rem] truncate text-right font-mono text-[11px]", c.status === "unknown" ? "text-mut" : "text-fg")} title={c.value}>{c.value}</span>
              </li>
            ))}
          </ul>
          <p className="pt-1 text-[10px] text-mut">Automated public-data checks. Not an audit or advice.</p>
        </div>
      )}
    </div>
  );
}
