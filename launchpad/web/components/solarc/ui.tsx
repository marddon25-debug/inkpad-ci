"use client";
// Shared look for the UniPad tools (/tools): numbered panels, quiet fields, a receipt before every send, run progress.
import { useEffect, useState, type ReactNode } from "react";

export type RowState = "waiting" | "sent" | "landed" | "failed";
export interface Row { wallet: string; amount: string; state: RowState; detail: string; links: Array<{ label: string; href: string }> }
export const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const TONE: Record<RowState, string> = { waiting: "text-mut", sent: "text-fg", landed: "text-up", failed: "text-danger" };
export const SIZES = [10, 50, 100, 200] as const;

// ── UI kit: one look for every panel (numbered steps, quiet fields, a receipt before every send) ─────────
export function Panel({ step, title, sub, right, done, children }: { step?: number | string; title: string; sub?: ReactNode; right?: ReactNode; done?: boolean; children?: ReactNode }) {
  return (
    <section className="card space-y-4 p-4 sm:p-6">
      <header className="flex items-start gap-3">
        {step !== undefined && <span className={"num mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[13px] font-bold ring-1 " + (done ? "bg-up/15 text-up ring-up/40" : "bg-gradient-to-br from-acc/40 to-acc/10 text-fg ring-acc/40")}>{done ? "✓" : step}</span>}
        <div className="min-w-0 flex-1">
          <h2 className="text-[17px] font-semibold leading-tight tracking-tight text-fg">{title}</h2>
          {sub && <p className="mt-1 text-[13px] leading-relaxed text-mut">{sub}</p>}
        </div>
        {right && <div className="shrink-0">{right}</div>}
      </header>
      {children}
    </section>
  );
}
export function Seg<T extends string>({ value, options, onChange, disabled }: { value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void; disabled?: boolean }) {
  return <div className="seg" role="group">{options.map(([k, t]) => <button key={k} type="button" className="seg-btn" aria-pressed={value === k} disabled={disabled} onClick={() => onChange(k)}>{t}</button>)}</div>;
}
export function Field({ label, hint, children, className = "" }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return <label className={"block min-w-0 space-y-1.5 " + className}><span className="text-[12px] font-semibold uppercase tracking-wide text-mut">{label}</span>{children}{hint && <span className="block text-[12px] leading-snug text-mut">{hint}</span>}</label>;
}
/** The cost summary shown before every send: plain lines, one bold total, problems in red, then the one button. */
export function Receipt({ lines, total, problems = [], notes = [], notes2, action }: { lines: Array<[string, ReactNode]>; total?: [string, ReactNode]; problems?: string[]; notes?: ReactNode[]; notes2?: ReactNode; action: ReactNode }) {
  return (
    <div className="space-y-2.5 rounded-2xl border border-white/[0.08] bg-gradient-to-b from-white/[0.04] to-white/[0.01] p-4 sm:p-5">
      {lines.map(([k, v]) => <div key={k} className="flex items-baseline justify-between gap-3 text-[13px]"><span className="text-mut">{k}</span><span className="num text-right text-fg">{v}</span></div>)}
      {total && <div className="flex items-baseline justify-between gap-3 border-t border-white/10 pt-2 text-[15px] font-semibold"><span className="text-fg">{total[0]}</span><span className="num text-right text-acc">{total[1]}</span></div>}
      {notes.map((n, i) => <p key={i} className="text-[12px] text-mut">{n}</p>)}
      {problems.map((p) => <p key={p} className="rounded-md bg-danger/10 px-2.5 py-1.5 text-[12px] text-danger">{p}</p>)}
      {notes2}
      <div className="pt-1">{action}</div>
    </div>
  );
}
export function More({ label = "Options", children }: { label?: string; children: ReactNode }) {
  return <details className="group rounded-lg border border-white/[0.06] px-3 py-2"><summary className="cursor-pointer list-none text-[12px] font-medium text-mut hover:text-fg">{label} <span className="inline-block transition group-open:rotate-90">›</span></summary><div className="space-y-3 pt-3">{children}</div></details>;
}
export const Problem = ({ text }: { text: string }) => (text ? <p role="alert" className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">{text}</p> : null);
export const TIERS = [["low", "Normal"], ["med", "Faster"], ["high", "Fastest"]] as const;
/** One selectable wallet list (Arc or Solana): generate N, select by chip, export, live balances. */
export function WalletList({ count, setCount, n, picked, total, chips, actions, items }: {
  count: string; setCount: (v: string) => void; n: number; picked: number; total: string;
  chips: Array<[string, () => void]>; actions: Array<[string, () => void, boolean?]>;
  items: Array<{ key: string; label: string; address: string; value: string; on: boolean; toggle: () => void }>;
}) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="tile"><div className="num text-[17px] font-semibold text-fg">{items.length}</div><div className="text-[11px] text-mut">wallets</div></div>
        <div className="tile"><div className="num text-[17px] font-semibold text-acc">{picked}</div><div className="text-[11px] text-mut">selected</div></div>
        <div className="tile"><div className="num truncate text-[17px] font-semibold text-fg">{total}</div><div className="text-[11px] text-mut">USDC held</div></div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] font-medium text-mut">How many</span>
        <div className="seg flex-1">{SIZES.map((k) => <button key={k} type="button" className="seg-btn" aria-pressed={n === k} onClick={() => setCount(String(k))}>{k}</button>)}</div>
        <input className="input w-20 py-1.5 text-center text-[13px]" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} aria-label="How many wallets" />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[12px] text-mut">Select</span>
        {chips.map(([t, f]) => <button key={t} type="button" className="chip-mut hover:text-fg" onClick={f}>{t}</button>)}
        <span className="ml-auto flex gap-1.5">{actions.map(([t, f, off]) => <button key={t} type="button" className="btn-ghost btn-sm" disabled={!!off} onClick={f}>{t}</button>)}</span>
      </div>
      <div className="max-h-72 divide-y divide-white/[0.05] overflow-auto rounded-xl border border-white/[0.07]">
        {items.map((x) => (
          <button key={x.key} type="button" onClick={x.toggle} aria-pressed={x.on}
            className={"flex w-full items-center gap-3 px-3 py-2 text-left text-[12px] transition " + (x.on ? "bg-acc/[0.08]" : "hover:bg-white/[0.03]")}>
            <span className={"flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] " + (x.on ? "border-acc bg-acc text-ink" : "border-white/25")}>{x.on ? "✓" : ""}</span>
            <span className="w-12 shrink-0 text-mut">{x.label}</span>
            <span className="truncate font-mono text-fg/80" title={x.address}>{short(x.address)}</span>
            <span className="num ml-auto shrink-0 text-fg">{x.value}</span>
          </button>
        ))}
        {!items.length && <p className="px-3 py-6 text-center text-[13px] text-mut">No wallets yet.</p>}
      </div>
    </div>
  );
}

/** Each state in plain words. */
const SAY: Record<RowState, string> = { landed: "arrived", sent: "on the way", waiting: "waiting", failed: "failed" };
const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`; };
/** Run progress, live: a bar, counts in plain words, how much has arrived and for how long it has been running. */
export function Rows({ rows, title, unit = "USDC", since, until, live = false }: { rows: Row[]; title: string; unit?: string; since?: number; until?: number; live?: boolean }) {
  const counts = rows.reduce((s, r) => ({ ...s, [r.state]: (s[r.state] ?? 0) + 1 }), {} as Record<string, number>);
  const pct = rows.length ? Math.round(((counts.landed ?? 0) + (counts.failed ?? 0)) * 100 / rows.length) : 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!live) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [live]);
  const arrived = rows.filter((r) => r.state === "landed").reduce((s, r) => s + (Number(r.amount.replace(/,/g, "")) || 0), 0);
  return (
    <Panel title={title} right={<span className="num text-[13px] text-mut">{counts.landed ?? 0}/{rows.length} arrived</span>}>
      <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]"><div className={"h-full rounded-full bg-acc transition-all " + (live ? "animate-pulse" : "")} style={{ width: `${Math.max(pct, live ? 3 : 0)}%` }} /></div>
      <div className="flex flex-wrap items-center gap-1.5">
        {(["landed", "sent", "waiting", "failed"] as const).filter((k) => counts[k]).map((k) => <span key={k} className={k === "landed" ? "chip-ok" : k === "failed" ? "chip-bad" : "chip-mut"}>{counts[k]} {SAY[k]}</span>)}
        <span className="num ml-auto text-[12px] text-mut">{arrived > 0 ? `${arrived.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${unit} arrived` : ""}{since && (live || until) ? `${arrived > 0 ? " · " : ""}${live ? "running " : "took "}${clock((live ? now : until!) - since)}` : ""}</span>
      </div>
      {live && <p className="text-[12px] text-mut">Updates by itself every second. You can leave this tab open; balances refresh as each transfer arrives.</p>}
      <div className="max-h-96 divide-y divide-white/[0.05] overflow-auto rounded-xl border border-white/[0.07]">
        {rows.map((r) => (
          <div key={r.wallet} className="px-3 py-2 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-fg/80" title={r.wallet}>{short(r.wallet)}{r.amount ? <span className="num text-mut"> · {r.amount} {unit}</span> : null}</span>
              <span className={"flex shrink-0 items-center gap-1.5 " + TONE[r.state]}><span className={"h-1.5 w-1.5 rounded-full bg-current " + (r.state === "sent" ? "animate-pulse" : "")} />{SAY[r.state]}</span>
            </div>
            <div className={"mt-0.5 text-[11px] " + (r.state === "failed" ? "text-danger" : "text-mut")}>{r.detail}</div>
            {r.links.length > 0 && <div className="mt-0.5 flex flex-wrap gap-x-3">{r.links.map((l) => <a key={l.href} className="text-[11px] text-mut hover:text-acc" href={l.href} target="_blank" rel="noreferrer">{l.label} ↗</a>)}</div>}
          </div>
        ))}
      </div>
    </Panel>
  );
}
