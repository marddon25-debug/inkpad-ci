"use client";
import { useEffect, useRef, useState } from "react";
import { ASSET_CHAINS, POPULAR_CHAIN_IDS, type AssetChain, type AssetToken } from "@/lib/assets";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";

// Shared "futuristic picker" kit used by every bridge surface (single + bulk), so the
// chain and asset lists look and behave identically everywhere.

/** Remote token logo (proxied same-origin when its CDN is allowlisted); a missing or failed
 *  image falls back to the shared generated avatar, never a broken-image icon. */
export function Logo({ src, alt, size = 20, address }: { src?: string; alt: string; size?: number; address?: string }) {
  return <TokenAvatar src={src} symbol={alt} address={address} size={size} />;
}

/** A bridge chain's logo: the provider's icon, else our own mark for that chainId, else a lettered disc.
 *  `medal`: on a coin medallion whose OUTER size is `size` (so swapping it in never moves the layout). */
export function ChainIcon({ chain, size = 20, medal = false }: { chain: AssetChain; size?: number; medal?: boolean }) {
  if (medal) return <ChainLogo provider shape="coin" chainKey={chain.key} chainId={chain.id} label={chain.name} src={chain.logoURI} size={size - 6} />;
  return <ChainLogo bare provider chainKey={chain.key} chainId={chain.id} label={chain.name} src={chain.logoURI} size={size} />;
}

/** Glass popover with a neon edge + search. `grid` renders chains as glowing tiles. */
export function Picker<T>({ open, onClose, items, onPick, render, placeholder, onSearch, loading, variant = "list", selected }: {
  open: boolean; onClose: () => void; items: T[]; onPick: (t: T) => void;
  render: (t: T) => React.ReactNode; placeholder: string;
  onSearch?: (q: string) => void; loading?: boolean;
  variant?: "list" | "grid"; selected?: (t: T) => boolean;
}) {
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) setQ(""); }, [open]);
  useEffect(() => { onSearch?.(q); }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", onDoc); document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div ref={ref} className="absolute z-40 mt-2 w-full overflow-hidden rounded-2xl border border-acc/25 bg-panel2/90 shadow-glow backdrop-blur-xl">
      <div className="h-px w-full bg-gradient-to-r from-transparent via-acc/70 to-transparent" />
      <div className="p-2">
        <div className="relative mb-2">
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder}
            className="w-full rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2 text-xs text-fg outline-none transition placeholder:text-mut focus:border-acc/50 focus:bg-white/[0.05]"
            spellCheck={false} />
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[10px] text-mut">esc</span>
        </div>
        {loading ? <div className="p-4 text-center text-[11px] text-mut">Searching…</div>
          : items.length === 0 ? <div className="p-4 text-center text-[11px] text-mut">No matches.</div>
          : variant === "grid" ? (
            <div className="grid max-h-72 grid-cols-3 gap-1.5 overflow-auto pr-0.5">
              {items.map((it, i) => (
                <button key={i} data-tilt onClick={() => { onPick(it); onClose(); }}
                  className={`group relative flex flex-col items-center gap-1.5 rounded-xl border p-2.5 text-center transition-all duration-150 ${
                    selected?.(it) ? "border-acc/60 bg-acc/10 shadow-glow"
                      : "border-white/[0.06] bg-white/[0.02] hover:-translate-y-0.5 hover:border-acc/40 hover:bg-white/[0.05]"}`}>
                  {render(it)}
                </button>
              ))}
            </div>
          ) : (
            <div className="max-h-72 overflow-auto pr-0.5">
              {items.map((it, i) => (
                <button key={i} onClick={() => { onPick(it); onClose(); }}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-all duration-150 ${
                    selected?.(it) ? "bg-acc/10 ring-1 ring-inset ring-acc/40" : "hover:bg-white/[0.06]"}`}>
                  {render(it)}
                </button>
              ))}
            </div>
          )}
      </div>
    </div>
  );
}

/** Chain tile for the grid picker (glow halo behind the logo). */
export const chainTile = (c: AssetChain) => (
  <>
    <span className="relative">
      <span className="absolute inset-0 -z-10 rounded-full bg-acc/25 opacity-0 blur-md transition-opacity duration-150 group-hover:opacity-100" />
      <ChainIcon chain={c} size={28} medal />
    </span>
    <span className="w-full truncate text-[11px] font-semibold leading-tight text-fg">{c.name}</span>
    <span className="text-[9px] uppercase tracking-wide text-mut">{c.coin}</span>
  </>
);

/** Rich asset row: logo, symbol over name, live price chip. */
export const tokenRow = (t: AssetToken) => (
  <>
    <Logo src={t.logoURI} alt={t.symbol} address={t.address} size={26} />
    <span className="flex-1 truncate">
      <span className="block text-sm font-bold leading-tight text-fg">{t.symbol}</span>
      <span className="block truncate text-[11px] leading-tight text-mut">{t.name}</span>
    </span>
    {t.priceUSD && Number(t.priceUSD) > 0 && (
      <span className="shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-mut">
        ${Number(t.priceUSD).toLocaleString("en-US", { maximumFractionDigits: 4 })}
      </span>
    )}
  </>
);

/** The button that opens a chain picker. */
export function ChainTrigger({ chain, onClick, open = false, label = "chain" }: { chain: AssetChain; onClick: () => void; open?: boolean; label?: string }) {
  return (
    <button
      onClick={onClick}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={`${label}: ${chain.name}`}
      className="flex w-full items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2.5 text-left transition hover:border-white/20">
      <ChainIcon chain={chain} size={20} medal />
      <span className="flex-1 truncate font-semibold text-fg">{chain.name}</span>
      <span className="text-[10px] text-mut">{chain.coin}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className="shrink-0 text-mut">
        <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

/** Popular-first, search-filtered chain list shared by every picker. */
export function useChainList(query: string): AssetChain[] {
  const q = query.trim().toLowerCase();
  const sorted = [...ASSET_CHAINS].sort((a, b) => {
    const pa = POPULAR_CHAIN_IDS.indexOf(a.id), pb = POPULAR_CHAIN_IDS.indexOf(b.id);
    return (pa === -1 ? 999 : pa) - (pb === -1 ? 999 : pb) || a.name.localeCompare(b.name);
  });
  return q ? sorted.filter((c) => c.name.toLowerCase().includes(q) || c.coin.toLowerCase().includes(q) || String(c.id) === q) : sorted;
}
