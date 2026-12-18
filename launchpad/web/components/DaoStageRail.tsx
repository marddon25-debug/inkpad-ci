"use client";
import clsx from "clsx";
import { Check, Close, Lock, ShieldCheck } from "@/components/icons";
import { fmtPct } from "@/components/DaoQuorumPlot";
import type { ProposalKind, ProposalView } from "@/lib/client/dao";

/**
 * A takeover is a PIPELINE, not three unrelated votes: cto_elect -> cto_fees ->
 * cto_dividend, each stage gated on the one before it having PASSED. Rendered as a rail so
 * the current position and the blocked remainder are one picture: the connector between
 * two stages is only solid where the earlier stage actually passed.
 */
export const CTO_STAGES: ProposalKind[] = ["cto_elect", "cto_fees", "cto_dividend"];

export const STAGE_TITLE: Record<string, string> = {
  cto_elect: "Elect a steward",
  cto_fees: "Hand over the fees",
  cto_dividend: "Split the stream",
};
const STAGE_WHAT: Record<string, string> = {
  cto_elect: "A mandate. No money moves.",
  cto_fees: "The money vote.",
  cto_dividend: "Shares it with the voters who still hold.",
};

export type StageStatus = "passed" | "open" | "failed" | "ready" | "blocked";

export interface StageNode {
  kind: ProposalKind;
  status: StageStatus;
  p?: ProposalView;
}

const STATUS_UI: Record<StageStatus, { chip: string; text: string; dot: string; ring: string }> = {
  passed: { chip: "chip-ok", text: "passed", dot: "bg-up text-ink", ring: "border-up/50" },
  open: { chip: "chip border-acc/40 bg-acc/10 text-acc", text: "open now", dot: "bg-acc text-ink", ring: "border-acc/50" },
  failed: { chip: "chip-bad", text: "failed", dot: "bg-down text-ink", ring: "border-down/50" },
  ready: { chip: "chip-mut", text: "can be raised", dot: "bg-white/10 text-fg", ring: "border-white/15" },
  blocked: { chip: "chip-mut", text: "locked", dot: "bg-white/[0.04] text-mut", ring: "border-white/10" },
};

/** The latest round of every stage for ONE token, plus what each stage is allowed to be. */
export function takeoverStages(forToken: ProposalView[]): StageNode[] {
  const latest = (k: ProposalKind) => {
    const rows = forToken.filter((x) => x.kind === k);
    if (!rows.length) return undefined;
    return rows.reduce((a, b) => {
      const ra = a.round ?? 1;
      const rb = b.round ?? 1;
      return rb > ra || (rb === ra && b.createdAt > a.createdAt) ? b : a;
    });
  };
  const out: StageNode[] = [];
  let priorPassed = true;
  for (const kind of CTO_STAGES) {
    const p = latest(kind);
    // A stage that exists reports what it actually is; only an unraised stage can be
    // "locked", and only because the stage before it has not passed.
    const status: StageStatus = p ? (p.status === "open" ? "open" : p.didPass ? "passed" : "failed") : priorPassed ? "ready" : "blocked";
    out.push({ kind, status, p });
    priorPassed = status === "passed";
  }
  return out;
}

/** Every token on this chain that has a takeover running, newest activity first. */
export function takeoverTokens(all: ProposalView[]): { token: string; symbol: string; stages: StageNode[] }[] {
  const seen = new Map<string, ProposalView[]>();
  for (const p of all) {
    if (!CTO_STAGES.includes(p.kind)) continue;
    const arr = seen.get(p.token);
    if (arr) arr.push(p);
    else seen.set(p.token, [p]);
  }
  return [...seen.entries()]
    .map(([token, rows]) => ({ token, symbol: rows[0].symbol, stages: takeoverStages(rows), at: Math.max(...rows.map((r) => r.createdAt)) }))
    .sort((a, b) => b.at - a.at)
    .map(({ token, symbol, stages }) => ({ token, symbol, stages }));
}

function detail(s: StageNode, i: number): string {
  const p = s.p;
  if (s.status === "blocked") return `needs stage ${i} to pass`;
  if (s.status === "ready") return i === 0 ? "nobody has raised it" : "stage cleared - not raised yet";
  if (!p) return "";
  if (s.status === "open") return `${fmtPct(p.quorumBps)} of ${fmtPct(p.reqQuorumBps)} · ${p.countedVoters}/${p.reqHolders} holders`;
  if (s.status === "passed") return `${fmtPct(p.quorumBps)} of supply · ${p.countedVoters} holders`;
  return p.missed.includes("supply") && p.missed.includes("holders") ? "missed both bars" : p.missed.includes("supply") ? "missed the supply bar" : p.missed.includes("holders") ? "missed the holder bar" : "no clear lead";
}

function Disc({ n, s, size = 28 }: { n: number; s: StageNode; size?: number }) {
  const ui = STATUS_UI[s.status];
  return (
    <span
      className={clsx("relative flex shrink-0 items-center justify-center rounded-full border font-display text-[11px] font-bold", ui.dot, ui.ring)}
      style={{ width: size, height: size }}
      aria-hidden
    >
      {s.status === "passed" ? <Check size={14} /> : s.status === "failed" ? <Close size={13} /> : s.status === "blocked" ? <Lock size={12} /> : n}
      {s.status === "open" && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-pulseDot rounded-full bg-acc ring-2 ring-[#06060a]" />}
    </span>
  );
}

function Body({ s, i, onPick }: { s: StageNode; i: number; onPick?: (id: string) => void }) {
  const ui = STATUS_UI[s.status];
  const dim = s.status === "blocked";
  const clickable = !!(s.p && onPick);
  return (
    <div className={clsx(dim && "opacity-60")}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={clsx("text-xs font-semibold", dim ? "text-mut" : "text-fg")}>{STAGE_TITLE[s.kind]}</span>
        <span className={ui.chip}>{ui.text}</span>
      </div>
      <p className="mt-0.5 text-[11px] leading-snug text-mut">{STAGE_WHAT[s.kind]}</p>
      <p className={clsx("num mt-0.5 text-[11px]", s.status === "open" ? "text-acc" : "text-mut")}>{detail(s, i)}</p>
      {clickable && (
        <button className="mt-1 text-[11px] font-semibold text-acc transition hover:underline" onClick={() => onPick!(s.p!.id)}>
          Open round {s.p!.round ?? 1}
        </button>
      )}
    </div>
  );
}

export function TakeoverRail({ symbol, stages, onPick, className }: { symbol?: string; stages: StageNode[]; onPick?: (id: string) => void; className?: string }) {
  // The rail is only solid where the pipeline actually flows. The half-connector before
  // the first disc has no stage behind it, so index -1 has to resolve rather than throw.
  const flows = (i: number) => stages[i]?.status === "passed";
  const link = (i: number) => (flows(i) ? "bg-up/60" : "bg-white/[0.18]");

  return (
    <div className={className}>
      {symbol && (
        <div className="mb-2 flex items-center gap-2">
          <ShieldCheck size={13} className="text-acc" />
          <span className="font-mono text-xs text-acc">${symbol}</span>
          <span className="text-[11px] text-mut">takeover</span>
        </div>
      )}

      {/* wide: one rail, three positions */}
      <div className="hidden sm:block">
        <div className="grid grid-cols-3">
          {stages.map((s, i) => (
            <div key={s.kind} className="flex items-center">
              <span className={clsx("h-px flex-1", i === 0 ? "invisible" : link(i - 1))} />
              <Disc n={i + 1} s={s} />
              <span className={clsx("h-px flex-1", i === 2 ? "invisible" : link(i))} />
            </div>
          ))}
        </div>
        <div className="mt-2 grid grid-cols-3 gap-3">
          {stages.map((s, i) => (
            <div key={s.kind} className="text-center">
              <div className="inline-block text-left">
                <Body s={s} i={i} onPick={onPick} />
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* narrow: the same rail, stood on end */}
      <div className="sm:hidden">
        {stages.map((s, i) => (
          <div key={s.kind} className="flex gap-3">
            <div className="flex flex-col items-center">
              <Disc n={i + 1} s={s} size={26} />
              {i < 2 && <span className={clsx("w-px flex-1", link(i))} style={{ minHeight: 18 }} />}
            </div>
            <div className={clsx("min-w-0 flex-1", i < 2 && "pb-3")}>
              <Body s={s} i={i} onPick={onPick} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
