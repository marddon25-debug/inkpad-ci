"use client";
// The bridge card's compact pieces, shared by the three engines when the unified card embeds them
// (CCTP / Relay / LI.FI): one amount field, one big "you receive", fee + time on ONE line with the
// route's detail behind a toggle, and an error line. Presentational only - every number, check and
// action stays in the engine that owns it.
import { useState, type ReactNode } from "react";
import clsx from "clsx";

/** Amount input + token chip, with balance / presets / warnings on one small line under it. */
export function AmountField({ value, onChange, token, bad, foot, label = "Amount" }: {
  value: string; onChange: (v: string) => void; token: ReactNode; bad?: boolean; foot?: ReactNode; label?: string;
}) {
  return (
    <div>
      <div className={clsx("flex items-center gap-2 rounded-xl border bg-white/[0.03] px-3 transition focus-within:border-acc/50", bad ? "border-danger/60" : "border-white/[0.08]")}>
        <input inputMode="decimal" placeholder="0.0" value={value} aria-label={label} data-early={`bridge-amount-${label}` /* typed before hydration: kept (lib/client/earlyInput.ts) */}
          onChange={(e) => onChange(e.target.value.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"))}
          className="h-[52px] min-w-0 flex-1 bg-transparent font-mono text-xl outline-none" />
        <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold text-fg">{token}</span>
      </div>
      {foot && <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-mut">{foot}</div>}
    </div>
  );
}

/** "Max" and quick-percent buttons for the amount foot line. */
export function Presets({ onPct }: { onPct: (pct: number) => void }) {
  return (
    <span className="ml-auto flex items-center gap-2">
      {[25, 50].map((p) => <button key={p} type="button" onClick={() => onPct(p)} className="tap text-acc hover:underline">{p}%</button>)}
      <button type="button" onClick={() => onPct(100)} className="tap font-semibold text-acc hover:underline">Max</button>
    </span>
  );
}

/** The one number that matters, then fee + time on a single line, the rest behind "Details". */
export function ReceiveBox({ amount, symbol, usd, state, fee, time, via, details }: {
  /** The formatted amount received, or null when there is no quote yet. */
  amount: string | null; symbol: string; usd?: string | null;
  /** What to show in place of the amount: idle hint, searching, or an error. */
  state?: { kind: "idle" | "loading" | "error"; text: string; onRetry?: () => void };
  fee?: string | null; time?: string | null; via?: string | null;
  details?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[11px] text-mut">You receive</span>
        {amount !== null ? (
          <span className="min-w-0 truncate text-right font-mono text-lg font-bold text-fg">
            {amount} <span className="text-sm">{symbol}</span>{usd && <span className="ml-1 text-[11px] font-normal text-mut">≈ {usd}</span>}
          </span>
        ) : (
          <span className={clsx("min-w-0 truncate text-right text-[12px]", state?.kind === "error" ? "text-warn" : "text-mut")} role={state?.kind === "error" ? "alert" : undefined}>
            {state?.kind === "loading" && <span className="mr-1.5 inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent align-[-2px]" />}
            {state?.text ?? "-"}
            {state?.onRetry && <button type="button" onClick={state.onRetry} className="tap ml-1.5 font-semibold text-acc hover:underline">Retry</button>}
          </span>
        )}
      </div>
      {(fee || time || via || details) && (
        <div className="mt-1 flex items-center gap-2 text-[11px] text-mut">
          <span className="min-w-0 flex-1 truncate">{[fee && `Fee ${fee}`, time, via && `via ${via}`].filter(Boolean).join(" · ")}</span>
          {details && (
            <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="tap shrink-0 text-acc hover:underline">
              {open ? "Hide" : "Details"}
            </button>
          )}
        </div>
      )}
      {open && details && <div className="mt-2 space-y-1 border-t border-white/[0.06] pt-2 text-[11px]">{details}</div>}
    </div>
  );
}

/** One label/value row inside "Details". */
export function DetailRow({ k, v }: { k: ReactNode; v: ReactNode }) {
  return <div className="flex items-start justify-between gap-3 text-mut"><span className="shrink-0">{k}</span><span className="min-w-0 text-right text-fg">{v}</span></div>;
}

/** A short, dismissible error line (why nothing was sent). */
export function ErrorLine({ text, onDismiss }: { text: string; onDismiss?: () => void }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-down/40 bg-down/[0.07] px-2.5 py-2 text-[11px]" role="alert">
      <span className="min-w-0 flex-1 text-fg">{text}</span>
      {onDismiss && <button type="button" onClick={onDismiss} className="tap text-mut hover:text-fg" aria-label="Dismiss">✕</button>}
    </div>
  );
}
