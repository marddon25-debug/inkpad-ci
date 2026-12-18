"use client";
// The bundle desk's token field as a picker (owner 2026-12-12: "can check with name, and contracts needs to be shown or
// prev browses, rather than inputing ca always"). Typing searches by name or ticker through the site's one token search
// (/api/search, ranked by lib/terminalSearch.ts like components/TerminalSearch.tsx), Starknet results only; a pasted
// contract always gets its own row. With nothing typed the list offers, with no typing: Recent (this browser, newest
// first, up to 10, pin / remove; the terminal search's recents too), "Your desk tokens" (the tokens this browser keeps
// desk wallets for: no new read) and Featured. Each row: logo, name, $TICKER, short contract, market cap when the search
// knows it ("-" otherwise is left out). Up / down / Enter / Escape. Picking hands the contract to the desk, which puts it
// in the URL (?token=) so a refresh or a shared link opens the same token.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { withBase } from "@/lib/basePath";
import { fmtUsdCompact, shortAddr } from "@/lib/format";
import { moveSel, rankHits, type RankableHit } from "@/lib/terminalSearch";
import { feltKey, pickerGroups, type RecentToken } from "@/lib/starknet/deskRecent";
import { TokenAvatar } from "@/components/TokenAvatar";
import { EcosystemPill } from "@/components/starknet/EcosystemPill";

export interface PickRow { address: string; symbol: string; name: string; logo: string; mcapUsd: number | null; group: string; pinned?: boolean; note?: string }

export function DeskTokenPicker({ value, onChange, onPick, recent, deskTokens, featured, busy, onPin, onRemove }: {
  value: string; onChange: (v: string) => void; onPick: (address: string) => void;
  recent: readonly RecentToken[]; deskTokens: readonly { address: string; symbol: string; n: number }[];
  featured: readonly { address: string; symbol: string; name: string }[];
  busy: boolean; onPin: (a: string) => void; onRemove: (a: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const [res, setRes] = useState<{ q: string; hits: RankableHit[]; open: string | null; error?: string } | null>(null);
  const [searching, setSearching] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const listId = useId();
  const q = value.trim();
  const typed = q.length > 0;

  // the site's token search, debounced (cached per query on the server and the CDN)
  useEffect(() => {
    if (q.length < 2) { setRes(null); setSearching(false); return; }
    setSearching(true);
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(withBase(`/api/search?q=${encodeURIComponent(q)}&chain=starknet`), { signal: ctl.signal })
        .then((r) => r.json())
        .then((d) => setRes({ q, hits: Array.isArray(d.hits) ? d.hits : [], open: d.open ?? null, error: d.error }))
        .catch((e) => { if (e?.name !== "AbortError") setRes({ q, hits: [], open: null, error: "Search didn't answer. Try again, or paste the contract." }); })
        .finally(() => { if (!ctl.signal.aborted) setSearching(false); });
    }, 200);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const groups = useMemo(() => {
    if (typed) {
      const sn = res && res.q === q ? res.hits.filter((h) => h.chain === "starknet") : [];
      const ranked = rankHits(sn, q);
      // a pasted contract always has a row (the desk reads its name and ticker when it loads)
      const k = feltKey(q);
      const pasted: PickRow[] = k && !ranked.some((h) => feltKey(h.address) === k) ? [{ address: k, symbol: "", name: "Pasted contract", logo: "", mcapUsd: null, group: "search", note: "load to read its name" }] : [];
      const rows: PickRow[] = [...pasted, ...ranked.slice(0, 12).map((h) => ({ address: h.address, symbol: h.symbol, name: h.name, logo: h.logo, mcapUsd: h.mcapUsd, group: "search" }))];
      return pickerGroups([{ key: "search", label: "Results", items: rows }]);
    }
    return pickerGroups<PickRow>([
      { key: "recent", label: "Recent", items: recent.map((r) => ({ address: r.address, symbol: r.symbol, name: r.name, logo: r.logo, mcapUsd: null, group: "recent", pinned: r.pinned })) },
      { key: "desk", label: "Your desk tokens", items: deskTokens.map((t) => ({ address: t.address, symbol: t.symbol, name: "", logo: "", mcapUsd: null, group: "desk", note: `${t.n} desk wallet${t.n === 1 ? "" : "s"}` })) },
      { key: "featured", label: "Featured", items: featured.map((t) => ({ address: t.address, symbol: t.symbol, name: t.name, logo: "", mcapUsd: null, group: "featured" })) },
    ]);
  }, [typed, res, q, recent, deskTokens, featured]);
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  useEffect(() => setSel(0), [q, open]);
  useEffect(() => { if (open) document.getElementById(`${listId}-${sel}`)?.scrollIntoView({ block: "nearest" }); }, [sel, open, listId]);

  const pick = (a: string) => { setOpen(false); onPick(a); };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (!open) setOpen(true); else setSel((i) => moveSel(i, flat.length, 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((i) => moveSel(i, flat.length, -1)); }
    else if (e.key === "Escape") { setOpen(false); }
    else if (e.key === "Enter") {
      e.preventDefault();
      const h = open ? flat[sel] : null;
      if (h) pick(h.address);
      else if (q) pick(q);
    }
  };

  let n = -1;
  const waiting = typed && searching && !flat.length;
  return (
    <div ref={box} className="relative min-w-0 flex-1" data-desk-token-picker>
      <input value={value} onChange={(e) => { onChange(e.target.value); setOpen(true); }} onKeyDown={onKeyDown} onFocus={(e) => { e.currentTarget.select(); setOpen(true); }}
        placeholder="Search by name or ticker, or paste a contract" role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={open && flat[sel] ? `${listId}-${sel}` : undefined}
        autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="go"
        className="min-h-11 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-[16px] text-fg outline-none focus:border-acc/50 focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-9 sm:text-[12px]" aria-label="Token: name, ticker or contract" />
      {open && (
        <div id={listId} role="listbox" aria-label="Tokens" className="absolute left-0 right-0 top-full z-40 mt-1 max-h-[min(420px,60vh)] overflow-y-auto overscroll-contain rounded-xl border border-white/10 bg-[#070727] p-1 shadow-2xl" data-desk-token-list>
          {waiting && <p className="px-3 py-3 text-[12px] text-mut" aria-live="polite">Searching…</p>}
          {typed && !waiting && !flat.length && <p className="px-3 py-3 text-[12px] text-mut">{res?.error ?? "No Starknet token by that name. Paste its contract address to load it."}</p>}
          {!typed && !flat.length && <p className="px-3 py-3 text-[12px] text-mut">Type a name or ticker, or paste a contract. Tokens you open show here next time.</p>}
          {groups.map((g) => (
            <div key={g.key} role="group" aria-label={g.label}>
              <p className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-mut">{g.label}</p>
              {g.items.map((r) => {
                n++;
                const i = n, on = i === sel;
                return (
                  <div key={`${g.key}:${r.address}`} id={`${listId}-${i}`} role="option" aria-selected={on} onPointerMove={() => setSel(i)}
                    className={`flex min-h-11 items-center gap-2 rounded-lg px-2 sm:min-h-10 ${on ? "bg-[#EC796B]/15" : ""}`} data-desk-token-row={g.key}>
                    <button type="button" onClick={() => pick(r.address)} className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc">
                      <TokenAvatar src={r.logo || null} symbol={r.symbol} address={r.address} chain="starknet" size={22} />
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5"><span className="truncate text-[12px] font-semibold text-fg">{r.name || r.symbol || "Unknown token"} {r.symbol ? <span className="font-normal text-mut">${r.symbol}</span> : null}</span><EcosystemPill token={r.address} /></span>
                        <span className="block truncate font-mono text-[10px] text-mut">{shortAddr(r.address)}{r.note ? <span className="font-sans"> · {r.note}</span> : null}</span>
                      </span>
                      {r.mcapUsd !== null && r.mcapUsd > 0 && <span className="num shrink-0 text-[11px] text-mut" title="Market cap">{fmtUsdCompact(r.mcapUsd)}</span>}
                    </button>
                    {g.key === "recent" && (
                      <>
                        <button type="button" onClick={() => onPin(r.address)} aria-pressed={!!r.pinned} aria-label={`${r.pinned ? "Unpin" : "Pin"} ${r.symbol || "token"}`} title={r.pinned ? "Unpin" : "Pin to the top"}
                          className={`inline-flex h-11 w-9 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold sm:h-8 ${r.pinned ? "text-[#EC796B]" : "text-mut hover:text-fg"}`} data-desk-token-pin>{r.pinned ? "Pinned" : "Pin"}</button>
                        <button type="button" onClick={() => onRemove(r.address)} aria-label={`Remove ${r.symbol || "token"} from recent`} title="Remove from recent"
                          className="inline-flex h-11 w-8 shrink-0 items-center justify-center rounded-md text-[14px] text-mut hover:text-down sm:h-8" data-desk-token-remove>×</button>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
      {busy && <span className="sr-only" aria-live="polite">Reading the token…</span>}
    </div>
  );
}
