"use client";
// Site-wide token search (⌘K / Ctrl+K, or the nav button): any token on any chain the app or the
// terminal can open - UniPad launches first-class, everything else through the indexers
// (/api/search, cached per query). Every row shows its chain and its contract, never a bare ticker.
import { useCallback, useEffect, useRef, useState } from "react";
import { useSiteName } from "@/components/starknet/brand";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { Avatar } from "./ui";
import { ChainLogo } from "./ChainLogo";
import { Close, Search } from "./icons";
import { withBase } from "@/lib/basePath";
import { fmtUsd, fmtUsdCompact, shortAddr } from "@/lib/format";
import { networkOf } from "@/lib/networks";
import { indexedChain } from "@/lib/terminalChains";
import type { SearchHit } from "@/lib/tokenSearch";
import { isStarkpadHost } from "@/lib/site";
import { directOpen, searchParams, starknetOnlyHits } from "@/lib/terminalSearch";

const OPEN_EVENT = "unipad:search";
/** Open the palette from anywhere (Discover's "search every chain" uses it). */
export const openSearch = (q = "") => window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: q }));

const OTHER: Record<string, string> = { solana: "Solana", "sui-mainnet": "Sui", "aptos-mainnet": "Aptos", starknet: "Starknet", ton: "TON", tron: "Tron" };
export const chainLabel = (k: string) => networkOf(k)?.label ?? indexedChain(k)?.label ?? OTHER[k] ?? k;

/** On a STARKPad host every token search is Starknet only (no chain tabs, no other chain's row). */
export function useStarknetOnlySearch(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => { setOn(isStarkpadHost(window.location.hostname)); }, []);
  return on;
}

export function SearchButton({ className }: { className?: string }) {
  return (
    <button type="button" onClick={() => openSearch()} aria-label="Search tokens on every chain" title="Search tokens (⌘K)"
      className={clsx("nav-control grid h-10 w-10 shrink-0 place-items-center transition hover:border-white/20", className)}>
      <Search size={15} />
    </button>
  );
}

export function SearchPalette() {
  const site = useSiteName(); // the "ours" badge and the footer name the site you are on, never another one
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [res, setRes] = useState<{ q: string; hits: SearchHit[]; open: string | null; error?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const snOnly = useStarknetOnlySearch();

  useEffect(() => {
    const onOpen = (e: Event) => { setOpen(true); const d = (e as CustomEvent).detail; if (typeof d === "string" && d) setQ(d); };
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen((v) => !v); } };
    window.addEventListener(OPEN_EVENT, onOpen);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener(OPEN_EVENT, onOpen); window.removeEventListener("keydown", onKey); };
  }, []);
  useEffect(() => { if (open) setTimeout(() => input.current?.focus(), 0); }, [open]);

  // debounced query; the server and CDN cache each distinct query
  useEffect(() => {
    const s = q.trim();
    if (!open || s.length < 2) { setRes(null); setBusy(false); return; }
    setBusy(true);
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(withBase(`/api/search?${searchParams(s, snOnly)}`), { signal: ctl.signal })
        .then((r) => r.json())
        .then((d) => { setRes({ q: s, hits: starknetOnlyHits(Array.isArray(d.hits) ? d.hits : [], snOnly), open: snOnly ? directOpen(s, null) : d.open ?? null, error: d.error }); setSel(0); })
        .catch((e) => { if (e?.name !== "AbortError") setRes({ q: s, hits: [], open: null, error: "Search did not answer. Try again." }); })
        .finally(() => setBusy(false));
    }, 250);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q, open, snOnly]);

  const close = useCallback(() => { setOpen(false); }, []);
  const go = useCallback((href: string) => { close(); router.push(href); }, [close, router]);

  if (!open) return null;
  const hits = res?.hits ?? [];
  return (
    <div className="fixed inset-0 z-[90] flex items-start justify-center bg-black/75 p-3 pt-[8vh]" onPointerDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div role="dialog" aria-modal="true" aria-label="Search tokens" className="flex max-h-[80vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[rgb(var(--surface-strong-rgb,23_20_54))] shadow-2xl">
        <div className="flex items-center gap-2 border-b border-white/[0.07] px-3">
          <Search size={15} className="shrink-0 text-mut" />
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") close();
              else if (e.key === "ArrowDown") { e.preventDefault(); setSel((i) => Math.min(hits.length - 1, i + 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setSel((i) => Math.max(0, i - 1)); }
              else if (e.key === "Enter") { const h = hits[sel]; if (h) go(h.href); else if (res?.open) go(res.open); }
            }}
            placeholder={snOnly ? "Name, ticker or contract address on Starknet" : "Name, ticker or contract address on any chain"}
            aria-label="Search tokens"
            spellCheck={false}
            autoCapitalize="none"
            className="h-12 min-w-0 flex-1 bg-transparent text-[15px] text-fg outline-none placeholder:text-mut"
            style={{ boxShadow: "none", border: 0 }} // the palette frame is the focus cue; the global field ring would box it in
          />
          {busy && <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-white/20 border-t-acc" aria-label="Searching" />}
          <button type="button" onClick={close} aria-label="Close search" className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-mut hover:text-fg"><Close size={14} /></button>
        </div>
        <ul className="overflow-y-auto p-1.5" role="listbox" aria-label="Results">
          {q.trim().length < 2 && <li className="px-3 py-6 text-center text-[13px] text-mut">{snOnly ? "Type a name or ticker, or paste a Starknet contract." : "Type a name or ticker, or paste a contract from any chain."}</li>}
          {res?.error && <li className="px-3 py-3 text-[13px] text-warn">{res.error}</li>}
          {res && !res.error && hits.length === 0 && !busy && (
            <li className="px-3 py-6 text-center text-[13px] text-mut">
              No token found for “{res.q}”.
              {res.open && <> <button type="button" onClick={() => go(res.open!)} className="font-semibold text-acc hover:underline">Open the address in the terminal</button></>}
            </li>
          )}
          {hits.map((h, i) => (
            <li key={`${h.chain}:${h.address}`} role="option" aria-selected={i === sel}>
              <button type="button" onMouseEnter={() => setSel(i)} onClick={() => go(h.href)}
                className={clsx("flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition", i === sel ? "bg-white/[0.07]" : "hover:bg-white/[0.04]")}>
                <span className="relative shrink-0">
                  <Avatar address={h.address} symbol={h.symbol} logo={h.logo} size={30} />
                  <span className="absolute -bottom-1 -right-1 grid h-3.5 w-3.5 place-items-center overflow-hidden rounded-full bg-ink" title={chainLabel(h.chain)}>
                    <ChainLogo chainKey={h.chain} label={chainLabel(h.chain)} size={12} shape="coin" />
                  </span>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate font-semibold text-fg">{h.symbol || "?"}</span>
                    <span className="truncate text-[12px] text-mut">{h.name}</span>
                    {h.ours && (site !== "STARKPad" || h.chain === "starknet") && <span className="shrink-0 rounded bg-acc/15 px-1 text-[9px] font-bold uppercase text-acc">{site}</span>}
                  </span>
                  <span className="flex flex-wrap items-center gap-x-2 text-[11px] text-mut">
                    <span>{chainLabel(h.chain)}</span>
                    <span className="font-mono" title={h.address}>{shortAddr(h.address)}</span>
                    {h.flags.map((f) => <span key={f} className={f.startsWith("not the official") ? "font-semibold text-down" : "text-warn"}>{f}</span>)}
                  </span>
                </span>
                <span className="shrink-0 text-right text-[11px]">
                  <span className="num block text-[13px] font-semibold text-fg">{h.priceUsd !== null ? fmtUsd(h.priceUsd) : "-"}</span>
                  <span className="num block text-mut">{h.mcapUsd !== null ? `mcap ${fmtUsdCompact(h.mcapUsd)}` : ""}{h.liquidityUsd !== null ? ` · liq ${fmtUsdCompact(h.liquidityUsd)}` : ""}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        <div className="border-t border-white/[0.07] px-3 py-1.5 text-[10px] text-mut">↑↓ to move · Enter to open · Esc to close · prices from Dexscreener for tokens not launched on {site}</div>
      </div>
    </div>
  );
}
