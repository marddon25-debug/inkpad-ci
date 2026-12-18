"use client";
// The one quote summary every trade and buy panel shows, pump.fun style:
//
//   You get            ≈ 1,234 TOKEN
//   Fees 4.3% (i)      via Relay   [gear]
//
// "Fees" is the SUM of every fee on this trade (lib/tradeFees.ts), from the same numbers the
// panel's quote uses. The (i) opens a compact breakdown (each fee, min received, impact) on hover
// or tap. Slippage lives behind the gear; the panel keeps its own default and clamp.
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Info, Sliders } from "@/components/icons";
import { feeLineText, partLabel, receiveText, slippageLabel, sumFees, type FeeExtra, type FeePart } from "@/lib/tradeFees";

export type { FeeExtra, FeePart } from "@/lib/tradeFees";

export interface SummaryDetail { label: string; value: string; warn?: boolean }

const SLIP_PRESETS_BPS = [50, 100, 200, 500];

/** Close a popover on an outside press or Escape. */
function useDismiss(open: boolean, close: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent | TouchEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("mousedown", off);
    document.addEventListener("touchstart", off);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", off);
      document.removeEventListener("touchstart", off);
      document.removeEventListener("keydown", key);
    };
  }, [open, close, ref]);
}

/** The slippage control: a small gear that opens presets and a custom field. */
/** Auto slippage (lib/autoSlippage.ts): when `active`, `bps` is the computed value and `label` reads "Auto 0.6%". */
export interface AutoSlip { active: boolean; label: string; reason: string; onAuto: () => void }

export function SlippageGear({ bps, onChange, presets = SLIP_PRESETS_BPS, auto }: { bps: number; onChange: (bps: number) => void; presets?: number[]; auto?: AutoSlip }) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), ref);
  return (
    <div ref={ref} className="relative" data-slippage-gear>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-label={`Trade settings, max slippage ${auto?.active ? auto.label : slippageLabel(bps)}`}
        className={clsx("grid h-7 w-7 place-items-center rounded-lg [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-9 text-mut transition hover:bg-white/[0.06] hover:text-fg", open && "bg-white/[0.06] text-fg")}>
        <Sliders size={13} />
      </button>
      {open && (
        <div role="dialog" aria-label="Max slippage" className="popover-panel absolute bottom-full right-0 z-40 mb-1.5 w-64 p-2.5 text-[12px]">
          <div className="mb-1.5 flex items-center justify-between text-mut"><span>Max slippage</span><span className="font-mono font-semibold text-fg">{auto?.active ? auto.label : slippageLabel(bps)}</span></div>
          <div className="flex gap-1">
            {auto && (
              <button type="button" aria-pressed={auto.active} onClick={() => { setCustom(""); auto.onAuto(); }}
                className={clsx("btn-ghost btn-sm flex-1 !min-h-8 px-0 text-[12px]", auto.active && "!border-acc/50 !text-acc")}>
                Auto
              </button>
            )}
            {presets.map((p) => (
              <button key={p} type="button" aria-pressed={bps === p} onClick={() => { setCustom(""); onChange(p); }}
                className={clsx("btn-ghost btn-sm flex-1 !min-h-8 px-0 text-[12px]", !auto?.active && bps === p && "!border-acc/50 !text-acc")}>
                {slippageLabel(p)}
              </button>
            ))}
            <div className="relative w-14 shrink-0">
              <input aria-label="Custom max slippage, in percent" inputMode="decimal" placeholder={String(bps / 100)} value={custom}
                onChange={(e) => {
                  const v = e.target.value.replace(/[^0-9.]/g, "");
                  setCustom(v);
                  const n = Number(v);
                  if (v.trim() && Number.isFinite(n) && n > 0) onChange(Math.round(n * 100));
                }}
                className="input h-full min-h-8 px-1.5 py-1 pr-4 text-center font-mono text-[12px]" />
              <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-[11px] text-mut">%</span>
            </div>
          </div>
          {auto?.active && <p className="mt-1.5 text-[11px] leading-snug text-mut">{auto.reason}</p>}
        </div>
      )}
    </div>
  );
}

/** The fee breakdown behind the (i). */
function FeeInfo({ parts, extras, details, slippageBps }: {
  parts: FeePart[]; extras: FeeExtra[]; details: SummaryDetail[]; slippageBps?: number;
}) {
  // Hover shows it; a tap pins it open (a tap on a touch screen fires no hover, and a click after
  // a hover must not close what the hover just opened).
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = hover || pinned;
  const ref = useRef<HTMLSpanElement>(null);
  useDismiss(open, () => { setPinned(false); setHover(false); }, ref);
  const total = sumFees(parts, extras);
  return (
    <span ref={ref} className="inline-flex" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <button type="button" onClick={() => setPinned((v) => !v)} aria-expanded={open} aria-label="Fee breakdown" className="grid h-5 w-5 place-items-center rounded-full text-mut hover:text-fg">
        <Info size={12} />
      </button>
      {open && (
        <span role="tooltip" className="popover-panel absolute inset-x-0 bottom-full z-40 mb-1 block p-2.5 text-[12px]" data-fee-breakdown>
          {parts.filter((p) => p.bps !== 0).map((p) => (
            <span key={p.label} className="flex justify-between gap-2 py-0.5">
              <span className="text-mut">{p.label}</span>
              <span className={clsx("truncate font-mono", p.bps === null ? "text-warn" : "text-fg")}>{partLabel(p)}{p.amount && p.bps !== null ? ` · ${p.amount}` : ""}</span>
            </span>
          ))}
          {extras.map((e) => (
            <span key={e.label} className="flex justify-between gap-2 py-0.5">
              <span className="text-mut">{e.label}</span>
              <span className={clsx("truncate font-mono", e.text === null ? "text-warn" : "text-fg")}>{e.text ?? "Unread"}</span>
            </span>
          ))}
          <span className="mt-1 flex justify-between gap-2 border-t border-white/[0.07] pt-1 font-semibold">
            <span className="text-mut">Total</span>
            <span className={clsx("font-mono", total.unread ? "text-warn" : "text-fg")}>{feeLineText(parts, extras)}</span>
          </span>
          {(details.length > 0 || typeof slippageBps === "number") && <span className="mt-1 block border-t border-white/[0.07] pt-1" />}
          {details.map((d) => (
            <span key={d.label} className="flex justify-between gap-2 py-0.5">
              <span className="text-mut">{d.label}</span>
              <span className={clsx("truncate font-mono", d.warn ? "text-warn" : "text-fg")}>{d.value}</span>
            </span>
          ))}
          {typeof slippageBps === "number" && (
            <span className="flex justify-between gap-2 py-0.5"><span className="text-mut">Max slippage</span><span className="font-mono text-fg">{slippageLabel(slippageBps)}</span></span>
          )}
        </span>
      )}
    </span>
  );
}

/**
 * "You get ≈ X", "Fees N%" with its breakdown, and the slippage gear.
 *
 * - `receive`: the formatted output ("1,234 $PEPE"), null while there is no quote.
 * - `fees`: every percentage fee on this trade; null while unpriced (the line shows "-").
 *   A part with `bps: null` makes the line "Unread".
 * - `extras`: fixed costs (a Relay fee in USD), appended to the line, never into the percentage.
 * - `show`: open the box with no quote yet, for an error or status passed as `children`.
 * - `slippage`: shows the gear when `onChange` is given; the panel owns the default and clamp.
 * - `children`: the panel's own warnings (high impact, thin liquidity, a fee that changed),
 *   rendered under the lines.
 */
export function TradeSummary({ receive, loading = false, show = false, fees, extras = [], minReceived, details = [], slippage, via, error, children, className }: {
  receive: string | null;
  loading?: boolean;
  /** Open the box even with no quote yet (an error or a fill status is in `children`). */
  show?: boolean;
  fees: FeePart[] | null;
  extras?: FeeExtra[];
  minReceived?: string | null;
  details?: SummaryDetail[];
  slippage?: { bps: number; onChange?: (bps: number) => void; presets?: number[]; auto?: AutoSlip };
  via?: string;
  error?: string | null;
  children?: ReactNode;
  className?: string;
}) {
  const gear = slippage?.onChange ? <SlippageGear bps={slippage.bps} onChange={slippage.onChange} presets={slippage.presets} auto={slippage.auto} /> : null;
  // ALWAYS shown (owner 2026-10-30: "it doesn't tell me the amount I'm getting"): before an amount it
  // says so, while quoting it shimmers, a failed quote says why. Never a blank box, never a missing line.
  void show;
  const youGet = receiveText({ receive, loading, error });
  const total = fees ? sumFees(fees, extras) : null;
  return (
    <div className={clsx("relative mt-3 space-y-1.5 rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-2.5", className)} data-trade-summary aria-live="polite">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] text-mut">You get</span>
        <span className={clsx("truncate font-mono text-[15px] font-semibold", youGet.kind === "amount" ? "text-fg" : "text-[13px] font-normal text-mut")} data-you-get={youGet.kind}>
          {youGet.kind === "loading" ? <span className="skeleton inline-block h-4 w-24 rounded align-middle" aria-label="Getting a quote" /> : youGet.text}
        </span>
      </div>
      <div className="flex items-center justify-between gap-2 text-[12px]" data-min-received>
        <span className="text-mut">Min received{slippage ? ` (${slippage.auto?.active ? slippage.auto.label : slippageLabel(slippage.bps)} slippage)` : ""}</span>
        <span className="truncate font-mono text-fg">{receive && minReceived ? minReceived : "-"}</span>
      </div>
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <span className="flex items-center gap-1 text-mut">
          Fees <span className={clsx("font-mono font-semibold", total?.unread ? "text-warn" : "text-fg")} data-fee-total>{fees ? feeLineText(fees, extras) : "-"}</span>
          {fees && <FeeInfo parts={fees} extras={extras} details={details} slippageBps={slippage?.bps} />}
        </span>
        <span className="flex items-center gap-2 text-[11px] text-mut">
          {via && <span>via {via}</span>}
          {gear}
        </span>
      </div>
      {error && <p className="text-[12px] leading-relaxed text-mut" role="alert">{error}</p>}
      {children}
    </div>
  );
}
