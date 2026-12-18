"use client";
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ChainLogo } from "@/components/ChainLogo";
import { STARKNET_LOGO } from "@/lib/starknet/logos";

export interface NetOpt { key: string; name: string; logo: string; note?: string; chainId?: number }
export const STARKNET_OPT: NetOpt = { key: "STARKNET", name: "Starknet", logo: STARKNET_LOGO };

/**
 * A network picker for either side of the bridge, searchable, with logos. Starknet is always the
 * first option: the bridge has Starknet on one side, so picking it here (or any other network on
 * the Starknet side) flips the direction instead of failing.
 */
export function NetPicker({ options, value, onChange, count }: { options: NetOpt[]; value: string; onChange: (key: string) => void; count?: number }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const cur = options.find((o) => o.key === value);
  const shown = options.filter((o) => o.name.toLowerCase().includes(q.trim().toLowerCase()));
  // Closes on a click outside or Escape (it used to stay open over the form).
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Network: ${cur?.name ?? "pick one"}`}
        className={clsx("flex items-center gap-1.5 rounded-full border py-1 pl-1 pr-2.5 text-xs font-semibold transition", open ? "border-acc/60 bg-acc/10" : "border-white/[0.1] bg-white/[0.04] hover:border-white/25")}>
        <ChainLogo provider shape="coin" chainKey={cur?.key ?? ""} chainId={cur?.chainId} label={cur?.name ?? "Network"} src={cur?.logo} size={14} />
        <span className="max-w-[9rem] truncate">{cur?.name ?? "Pick a network"}</span>
        <svg viewBox="0 0 10 6" className="h-1.5 w-2.5 text-mut" aria-hidden><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-1.5 max-h-80 w-[min(20rem,calc(100vw-3rem))] overflow-auto rounded-xl border border-white/10 bg-[#0b0b26] p-1.5 shadow-2xl">
          <input autoFocus className="input mb-1 py-1.5 text-xs" placeholder={`Search ${count ?? options.length} networks`} value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="grid grid-cols-2 gap-0.5">
            {shown.map((o) => (
              <button key={o.key} type="button" onClick={() => { onChange(o.key); setOpen(false); setQ(""); }}
                className={clsx("flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-white/[0.06]", o.key === value && "bg-white/[0.06]", o.key === STARKNET_OPT.key && "col-span-2 font-semibold")}>
                <ChainLogo bare provider chainKey={o.key} chainId={o.chainId} label={o.name} src={o.logo} size={16} /> <span className="truncate">{o.name}</span>
                {o.note && <span className="ml-auto text-[9px] text-mut">{o.note}</span>}
              </button>
            ))}
            {!shown.length && <p className="col-span-2 px-2 py-3 text-center text-xs text-mut">No network matches “{q}”.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

/** One side of the bridge: "You send" / "You receive", the network on the right. */
export function Side({ label, net, children }: { label: string; net: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.035] p-4 transition focus-within:border-white/20">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-xs text-mut">{label}</span>
        {net}
      </div>
      {children}
    </div>
  );
}

/** The big amount, as in the swap box (an input, or the quoted output). */
export const AMOUNT_CLS = "w-full min-w-0 bg-transparent font-display text-3xl font-semibold outline-none placeholder:text-white/25";

/** The ⇅ between the two sides: swaps From and To. */
export function FlipButton({ onClick }: { onClick: () => void }) {
  return (
    <div className="relative z-10 -my-4 flex justify-center">
      <button type="button" onClick={onClick} aria-label="Swap from and to" title="Swap from and to"
        className="grid h-10 w-10 place-items-center rounded-xl border border-white/10 bg-[var(--panel)] text-base text-fg shadow-lg transition hover:border-acc/60 hover:text-acc">
        ⇅
      </button>
    </div>
  );
}
