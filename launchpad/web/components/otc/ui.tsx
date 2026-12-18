"use client";
// Small building blocks of the OTC desk: the sheet (bottom sheet on phones, dialog from sm up), a
// segmented control, labelled fields and summary rows. Same look as the swap token picker.
import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Close } from "@/components/icons";
import { TokenAvatar } from "@/components/TokenAvatar";
import { fmtPct, fmtWei, unitsToInput } from "@/lib/format";

export function Sheet({ open, onClose, title, children, wide = false }: { open: boolean; onClose: () => void; title: React.ReactNode; children: React.ReactNode; wide?: boolean }) {
  const id = useId();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    const o = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", k); document.body.style.overflow = o; };
  }, [open, onClose]);
  if (!open || !mounted) return null;
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-end justify-center sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-labelledby={id}>
      <button type="button" tabIndex={-1} aria-label="Close" onClick={onClose} className="absolute inset-0 bg-black/75" />
      <div className={clsx("relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-[22px] border border-white/[0.08] bg-[rgb(var(--surface-strong-rgb))] shadow-2xl sm:max-h-[86dvh] sm:rounded-[22px]", wide ? "sm:w-[640px]" : "sm:w-[460px]")}>
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-5 py-3.5">
          <h2 id={id} className="min-w-0 truncate text-[15px] font-semibold text-white">{title}</h2>
          <button type="button" onClick={onClose} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-mut transition hover:bg-white/5 hover:text-white" aria-label="Close">
            <Close size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function Seg<T extends string>({ value, onChange, options, label, size = "md" }: { value: T; onChange: (v: T) => void; options: { v: T; label: React.ReactNode; count?: number }[]; label: string; size?: "sm" | "md" }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex max-w-full gap-0.5 overflow-x-auto rounded-xl border border-white/[0.08] bg-black/25 p-0.5 [scrollbar-width:none]">
      {options.map((o) => (
        <button
          key={o.v}
          type="button"
          role="radio"
          aria-checked={value === o.v}
          onClick={() => onChange(o.v)}
          className={clsx(
            "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[10px] font-semibold transition",
            size === "sm" ? "px-2.5 py-1 text-[12px]" : "px-3 py-1.5 text-[13px]",
            value === o.v ? "bg-white/[0.09] text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.08)]" : "text-mut hover:text-white",
          )}
        >
          {o.label}
          {o.count != null && <span className="rounded-full bg-white/[0.07] px-1.5 font-mono text-[10px] font-medium text-mut">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <label className={clsx("block", className)}>
      <span className="mb-1 flex items-center justify-between gap-2 text-[12px] text-mut">
        <span>{label}</span>
        {hint && <span className="truncate text-[11px]">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

export function SumRow({ k, v, strong = false }: { k: React.ReactNode; v: React.ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-[13px]">
      <span className="text-mut">{k}</span>
      <span className={clsx("min-w-0 truncate text-right font-mono", strong ? "font-semibold text-white" : "text-fg")}>{v}</span>
    </div>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 py-1.5 text-[13px] text-fg">
      <span>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={clsx("relative h-5 w-9 shrink-0 rounded-full border transition", checked ? "border-acc/60 bg-acc/70" : "border-white/15 bg-white/[0.06]")}
      >
        <span className={clsx("absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white shadow transition-all", checked ? "left-[18px]" : "left-0.5")} />
      </button>
    </label>
  );
}

export function TokenDot({ symbol, size = 32 }: { symbol: string; size?: number }) {
  const s = (symbol || "?").replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase() || "?";
  let h = 0;
  for (const ch of symbol) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-full font-bold text-white/90 ring-1 ring-white/10"
      style={{ width: size, height: size, fontSize: Math.max(9, size / 3.2), background: `linear-gradient(135deg, hsl(${h} 70% 42%), hsl(${(h + 50) % 360} 70% 28%))` }}
    >
      {s}
    </span>
  );
}

/** A token / coin / NFT with its logo: the verified mark or the token's own image, else the
 *  app's generated avatar (never a borrowed brand mark). */
export function Coin({ logo, symbol, address, size = 32, square = false }: { logo?: string | null; symbol: string; address?: string; size?: number; square?: boolean }) {
  return <TokenAvatar src={logo || undefined} symbol={symbol} address={address} size={size} square={square} />;
}

/** "12.5 [logo] USDC": an amount in a token, with that token's logo. */
export function Amount({ text, logo, symbol, address, size = 14, className }: { text: string; logo?: string | null; symbol: string; address?: string; size?: number; className?: string }) {
  return (
    <span className={clsx("inline-flex min-w-0 items-center gap-1 font-mono", className)}>
      <span className="truncate">{text}</span>
      <Coin logo={logo} symbol={symbol} address={address} size={size} />
      <span className="truncate">{symbol}</span>
    </span>
  );
}

/** `part` as a percent of `whole` (base units), or null when either is unknown / zero. */
export function pctOf(part: bigint | null | undefined, whole: bigint | string | null | undefined): number | null {
  const w = whole == null || whole === "" ? null : BigInt(whole);
  if (part == null || w == null || w <= 0n) return null;
  return Number((part * 100_000_000n) / w) / 1_000_000;
}

/** "12.5% of supply" etc., "-" when unknown. */
export const pctText = (p: number | null) => fmtPct(p);

const CHIPS = [25, 50, 75, 100] as const;

/** An amount field with the balance above it, 25 / 50 / 75 / Max chips and a percent slider.
 *  Every preset goes through unitsToInput (rounded DOWN), so Max never exceeds the balance.
 *  `max` is the cap in base units (a wallet balance, or what is left in a listing). */
export function AmountPicker({ value, onChange, max, decimals, symbol, logo, address, maxLabel = "Balance", whole = false, error, extra, inputLabel = "Amount" }: {
  value: string; onChange: (v: string) => void; max: bigint | null; decimals: number; symbol: string; logo?: string; address?: string;
  maxLabel?: string; whole?: boolean; error?: string | null; extra?: React.ReactNode; inputLabel?: string;
}) {
  const set = (pct: number) => {
    if (max == null) return;
    const raw = pct >= 100 ? max : (max * BigInt(Math.round(pct * 100))) / 10_000n;
    onChange(whole ? raw.toString() : unitsToInput(raw, decimals));
  };
  const typed = (() => {
    const s = value.trim();
    if (!s || !/^\d*\.?\d*$/.test(s)) return null;
    const [i, f = ""] = s.split(".");
    if (!whole && f.length > decimals) return null;
    return BigInt((i || "0") + (whole ? "" : f.padEnd(decimals, "0")));
  })();
  const pct = typed != null && max && max > 0n ? Math.min(100, Number((typed * 10_000n) / max) / 100) : 0;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2 text-[12px] text-mut">
        <span>Amount</span>
        <span className="truncate">{maxLabel}: <span className="font-mono text-fg">{max == null ? "-" : whole ? max.toString() : fmtWei(max, decimals)}</span> {symbol}</span>
      </div>
      <div className={clsx("flex items-center gap-2 rounded-[10px] border bg-black/30 px-3 focus-within:border-acc/50", error ? "border-danger/60" : "border-white/[0.09]")}>
        <input className="h-11 w-full min-w-0 bg-transparent font-mono text-[15px] text-white outline-none placeholder:text-mut/60" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} placeholder="0" aria-label={inputLabel} aria-invalid={!!error} />
        <Coin logo={logo} symbol={symbol} address={address} size={18} />
        <span className="max-w-[6rem] shrink-0 truncate text-[12px] text-mut">{symbol}</span>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        {CHIPS.map((p) => (
          <button key={p} type="button" disabled={max == null || max === 0n} onClick={() => set(p)}
            className={clsx("rounded-md px-2 py-1 font-mono text-[11px] font-semibold transition disabled:opacity-40", Math.abs(pct - p) < 0.01 && typed ? "bg-acc/25 text-white" : "bg-white/[0.06] text-fg hover:bg-white/[0.12]")}>
            {p === 100 ? "Max" : `${p}%`}
          </button>
        ))}
        <input type="range" min={0} max={100} step={1} value={Math.round(pct)} disabled={max == null || max === 0n} onChange={(e) => set(Number(e.target.value))}
          aria-label="Percent of balance" className="ml-1 h-1 min-w-0 flex-1 cursor-pointer accent-[rgb(var(--acc-rgb))] disabled:opacity-40" />
        <span className="w-10 shrink-0 text-right font-mono text-[11px] text-mut">{typed ? fmtPct(pct, { dp: pct < 10 ? 1 : 0 }) : "0%"}</span>
      </div>
      {error ? <p role="alert" className="mt-1 text-[12px] text-danger">{error}</p> : extra ? <div className="mt-1 text-[11px] text-mut">{extra}</div> : null}
    </div>
  );
}
