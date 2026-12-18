"use client";
// A chain picker with logos and search (replaces the plain <select> on /tools): popular chains first, then the rest.
// Logos are our own marks (components/ChainMarks, by chain id), with the provider logo loaded same-origin when known.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChainLogo } from "@/components/ChainLogo";
import type { BulkChain } from "@/lib/bulk/chains";

const POPULAR = ["solana", "eth", "bas", "bsc", "arc", "arb", "opt", "pol", "ava", "robinhood", "uni", "zksync"];

export function chainIcon(c: BulkChain, size = 18) {
  return <ChainLogo chainKey={c.key === "solana" ? "solana" : c.key === "arc" ? "arc" : c.key} provider={c.family === "evm" && c.key !== "arc"} chainId={c.chainId} label={c.name} src={c.logo ?? undefined} size={size} bare />;
}

export function ChainPicker({ label, value, chains, onChange }: { label: string; value: string; chains: readonly BulkChain[]; onChange: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  // the list is drawn FIXED on top of the page (cards later in the page would otherwise paint over it)
  const [at, setAt] = useState<{ top: number; left: number; width: number; up: boolean } | null>(null);
  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const up = window.innerHeight - r.bottom < 340 && r.top > window.innerHeight - r.bottom;
    setAt({ top: up ? r.top - 4 : r.bottom + 4, left: r.left, width: r.width, up });
  };
  const cur = chains.find((c) => c.key === value) ?? chains[0];
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { const t = e.target as Node; if (box.current && !box.current.contains(t) && !list.current?.contains(t)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    place();
    document.addEventListener("mousedown", close); document.addEventListener("keydown", esc);
    window.addEventListener("scroll", place, true); window.addEventListener("resize", place);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [open]);
  const groups = useMemo(() => {
    const hit = chains.filter((c) => !q || c.name.toLowerCase().includes(q.toLowerCase()) || c.gasSymbol.toLowerCase().includes(q.toLowerCase()));
    const pop = hit.filter((c) => POPULAR.includes(c.key)).sort((a, b) => POPULAR.indexOf(a.key) - POPULAR.indexOf(b.key));
    const rest = hit.filter((c) => !POPULAR.includes(c.key)).sort((a, b) => a.name.localeCompare(b.name));
    return [["Popular", pop], ["More chains", rest]] as const;
  }, [chains, q]);
  return (
    <div className="block space-y-1.5" ref={box}>
      <span className="text-[12px] font-medium text-mut">{label}</span>
      <div className="relative">
        <button ref={btn} type="button" aria-haspopup="listbox" aria-expanded={open} aria-label={`${label}: ${cur?.name ?? ""}`} onClick={() => { setOpen((v) => !v); setQ(""); }}
          className="input flex w-full items-center gap-2 text-left">
          {cur && chainIcon(cur, 20)}
          <span className="flex-1 truncate text-fg">{cur?.name}</span>
          <span className="text-mut" aria-hidden>▾</span>
        </button>
        {open && at && createPortal(
          <div ref={list} role="listbox" className="fixed z-[80] max-h-80 overflow-auto rounded-xl border border-white/10 bg-[#121218] p-1.5 shadow-2xl"
            style={{ left: at.left, width: at.width, ...(at.up ? { bottom: window.innerHeight - at.top } : { top: at.top }) }}>
            <input autoFocus className="input mb-1.5 py-1.5 text-[13px]" placeholder="Search chains" value={q} onChange={(e) => setQ(e.target.value)} />
            {groups.map(([g, list]) => list.length ? (
              <div key={g}>
                <div className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-mut">{g}</div>
                {list.map((c) => (
                  <button key={c.key} type="button" role="option" aria-selected={c.key === value} onClick={() => { onChange(c.key); setOpen(false); }}
                    className={"flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] transition " + (c.key === value ? "bg-acc/15 text-fg" : "text-fg/85 hover:bg-white/[0.05]")}>
                    {chainIcon(c, 18)}
                    <span className="flex-1 truncate">{c.name}</span>
                    {c.note && <span className="text-[11px] text-mut">{c.note}</span>}
                    {c.localOnly && <span className="text-[10px] text-mut">one chain</span>}
                  </button>
                ))}
              </div>
            ) : null)}
            {groups.every(([, l]) => !l.length) && <p className="px-2 py-3 text-[12px] text-mut">No chain matches.</p>}
          </div>,
          document.body,
        )}
      </div>
    </div>
  );
}
