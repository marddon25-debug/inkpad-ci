"use client";
// The launch form's "Paired with" picker (owner 2026-12-07: "paired needs to be with logos there"): a button that opens
// a list where every pair shows its logo, symbol and a short note (name, measured pool depth). An accessible listbox
// (ARIA 1.2 select-only combobox pattern): arrows / Home / End / type-ahead move, Enter or Space picks, Escape closes,
// a click outside closes. Logos come from the same source as every pair picker (PairAssetLogo, lib/pairLogos.ts).
import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { PairAssetLogo } from "@/components/PairingPicker";
import { pairNote } from "@/lib/starknet/launchSections";

/** `disabled`: why this pair can't be picked yet (the row stays listed, greyed, with the reason; never selectable). */
export interface PairOpt { address: string; symbol: string; name: string; depth: "deep" | "medium" | "thin" | null; disabled?: string }

export function PairSelect({ id, options, value, onChange, labelledBy }: { id: string; options: PairOpt[]; value: string; onChange: (address: string) => void; labelledBy: string }) {
  const [open, setOpen] = useState(false);
  const cur = Math.max(0, options.findIndex((o) => o.address === value));
  const [hi, setHi] = useState(cur);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const lid = useId();
  const sel = options[cur];
  const optId = (i: number) => `${lid}-o${i}`;
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  useEffect(() => { if (open) document.getElementById(optId(hi))?.scrollIntoView({ block: "nearest" }); }); // keep the highlighted row in view
  const show = (i = cur) => { setHi(i); setOpen(true); };
  const pick = (i: number) => { const o = options[i]; if (o?.disabled) return; if (o) onChange(o.address); setOpen(false); };
  const onKey = (e: React.KeyboardEvent) => {
    const n = options.length;
    if (!n) return;
    const go = (i: number) => { e.preventDefault(); if (open) setHi(i); else show(i); };
    switch (e.key) {
      case "ArrowDown": return go(open ? Math.min(n - 1, hi + 1) : cur);
      case "ArrowUp": return go(open ? Math.max(0, hi - 1) : cur);
      case "Home": return go(0);
      case "End": return go(n - 1);
      case "Enter": case " ": e.preventDefault(); return open ? pick(hi) : show();
      case "Escape": if (open) { e.preventDefault(); setOpen(false); } return;
      case "Tab": if (open) { if (options[hi]?.disabled) setOpen(false); else pick(hi); } return;
      default:
        if (e.key.length === 1 && /\S/.test(e.key)) {
          const k = e.key.toLowerCase();
          const start = open ? hi : cur;
          for (let s = 1; s <= n; s++) { const i = (start + s) % n; if (options[i].symbol.toLowerCase().startsWith(k)) return go(i); }
        }
    }
  };
  return (
    <div ref={root} className="relative mt-1">
      <button type="button" id={id} role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-controls={lid} aria-labelledby={labelledBy}
        aria-activedescendant={open ? optId(hi) : undefined} onClick={() => (open ? setOpen(false) : show())} onKeyDown={onKey}
        className={clsx("flex min-h-[40px] w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-xs font-semibold transition", open ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-fg hover:border-white/20")}>
        {sel ? <PairAssetLogo chain="starknet" address={sel.address} symbol={sel.symbol} size={20} /> : null}
        <span className="min-w-0 flex-1 truncate font-mono">{sel?.symbol ?? "Pick a pair"}</span>
        {sel?.depth && <span className="shrink-0 text-[10.5px] font-normal text-mut">{pairNote("", sel.depth)}</span>}
        <span aria-hidden className={clsx("shrink-0 text-mut transition-transform", open && "rotate-180")}>▾</span>
      </button>
      <ul ref={list} id={lid} role="listbox" aria-labelledby={labelledBy} hidden={!open} tabIndex={-1}
        className="absolute inset-x-0 z-30 mt-1 max-h-[min(320px,60vh)] overflow-y-auto overscroll-contain rounded-xl border border-white/[0.1] bg-[var(--panel)] p-1 shadow-[0_18px_40px_-16px_rgba(0,0,0,.8)]">
        {options.map((o, i) => (
          <li key={o.address} id={optId(i)} role="option" aria-selected={i === cur} aria-disabled={o.disabled ? "true" : undefined} title={o.disabled || undefined}
            onPointerMove={() => hi !== i && setHi(i)} onClick={() => pick(i)} data-pair-disabled={o.disabled ? "" : undefined}
            className={clsx("flex min-h-[44px] items-center gap-2.5 rounded-lg px-2 py-1.5", o.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer", i === hi && "bg-white/[0.06]", i === cur && "text-[#EC796B]")}>
            <PairAssetLogo chain="starknet" address={o.address} symbol={o.symbol} size={24} />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-[13px] font-semibold">{o.symbol}</span>
              {o.disabled ? <span className="block truncate text-[11px] text-mut">{o.disabled}</span>
                : pairNote(o.name, o.depth) && <span className="block truncate text-[11px] text-mut">{pairNote(o.name, o.depth)}</span>}
            </span>
            {o.disabled ? <span className="shrink-0 rounded-full border border-white/[0.12] px-1.5 py-0.5 text-[10px] font-semibold text-mut">Closed</span>
              : i === cur && <span className="shrink-0 text-[11px] font-semibold">Selected</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
