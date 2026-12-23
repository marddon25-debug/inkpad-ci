"use client";
// "Pair with" on the launch form: the pad's pairing coins in the site's own list, as "Pay with" in the trade box has it.
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { CaretDown, Check } from "@/components/icons";
import { InkCoin } from "./InkCoin";
import { useInkRows } from "./useInkRows";

export function InkPairWith({ coins, value, onPick }: { coins: readonly { address: string; symbol: string }[]; value: string; onPick: (address: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null), now = coins.find((q) => q.address.toLowerCase() === value.toLowerCase());
  useInkRows(ref, open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const off = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", off); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", off); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div ref={ref} className="relative mt-1" data-ink-pair={now?.symbol ?? ""}>
      <button type="button" className="input flex w-full items-center gap-2.5 text-left" aria-haspopup="listbox" aria-expanded={open} aria-label={`Pair with: ${now?.symbol ?? "pick a coin"}`} onClick={() => setOpen((v) => !v)} data-ink-pair-open>
        {now ? <InkCoin address={now.address} symbol={now.symbol} size={20} className="shrink-0" /> : null}
        <span className="min-w-0 flex-1 truncate">{now?.symbol ?? "Pick a coin"}</span>
        <CaretDown size={13} className={clsx("shrink-0 text-mut transition", open && "rotate-180")} />
      </button>
      {open && (
        <div role="listbox" aria-label="Pair with" className="popover-panel absolute inset-x-0 top-full z-30 mt-1 max-h-[268px] overflow-y-auto overscroll-contain p-1.5">
          {coins.map((q) => (
            <button key={q.address} type="button" role="option" aria-selected={q === now} onClick={() => { setOpen(false); if (q !== now) onPick(q.address); }} data-ink-pair-is={q.address.toLowerCase()}
              className={clsx("flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 text-left transition hover:bg-white/[0.06]", q === now && "bg-white/[0.08]")}>
              <InkCoin address={q.address} symbol={q.symbol} size={20} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-white">{q.symbol}</span>
              <Check size={14} className={clsx("shrink-0 text-acc", q !== now && "invisible")} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
