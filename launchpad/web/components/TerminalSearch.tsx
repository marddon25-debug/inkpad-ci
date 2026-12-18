"use client";
// The one token search (owner 2026-12-07: "the search needs to be better, and clear"), dexscreener / pump.fun style:
// an always-visible field at the top of the page, "/" or Cmd/Ctrl+K to focus, instant results from /api/search
// (lib/server/tokenSearch.ts) merged with the page's own tokens (`local`, e.g. STARKPad's board) and ranked by
// lib/terminalSearch.ts: our tokens first, then exact contract, exact ticker, prefix, contained ("wolf" finds SWOLF),
// fuzzy. Each row: logo, name, $TICKER, chain, price, 24h move, market cap and the Vetted / SAFU and look-alike badges.
// A pasted contract always gets a row. Arrow keys / Enter (opens the top result) / Escape; full screen on a phone.
// `onQuery` hands every keystroke to the page (STARKPad's Discover filters its grid with it). Unknown figures print "-".
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { fmtUsd, fmtUsdCompact, shortAddr } from "@/lib/format";
import { activeChip, chainChips, directOpen, filterByChip, fmtChange, mergeHits, moveSel, pastedHit, rankHits, addrKey, searchHotkey, searchParams, starknetOnlyHits, SEARCH_EMPTY, SEARCH_PLACEHOLDER, type RankableHit } from "@/lib/terminalSearch";
import type { SearchHit } from "@/lib/tokenSearch";
import { lookalikeOf } from "@/lib/starknet/lookalike";
import { hideImpersonators } from "@/lib/starknet/tokenSearch";
import { TokenAvatar } from "./TokenAvatar";
import { ChainLogo } from "./ChainLogo";
import { chainLabel, useStarknetOnlySearch } from "./SearchPalette";
import { Search } from "./icons";
import { VetBadges } from "./starknet/VetBadges";
import { vetFlagsOf } from "@/lib/starknet/vetBadges";
import { LookalikePill } from "./starknet/LookalikePill";
import { EcosystemPill } from "./starknet/EcosystemPill";
import { FEATURED_TAG, featuredPins } from "@/lib/starknet/featuredTokens";

type Hit = SearchHit & RankableHit & { lpLock?: string; checkFailed?: boolean };
type Res = { q: string; hits: Hit[]; open: string | null; error?: string };

export function TerminalSearch({ prefer, className, local, onQuery, size = "md", placeholder = SEARCH_PLACEHOLDER }: {
  /** the page's chain: its chip is picked first */ prefer?: string; className?: string;
  /** the page's own tokens (searched instantly, merged with the server's answer) */ local?: readonly Hit[] | null;
  /** every change of the query (the page filters its own list with it) */ onQuery?: (q: string) => void;
  size?: "md" | "lg";
  /** the box's hint (STARKPad's phone layout passes a shorter one); default SEARCH_PLACEHOLDER */ placeholder?: string;
}) {
  const router = useRouter();
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [q, setQRaw] = useState("");
  const [open, setOpen] = useState(false);
  const [res, setRes] = useState<Res | null>(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const [chip, setChip] = useState("auto");
  const [mac, setMac] = useState(true);
  const listId = "terminal-search-list";
  // a STARKPad host searches Starknet only: no chain chips, no other chain's row (owner 2026-12-16)
  const snOnly = useStarknetOnlySearch();
  const setQ = useCallback((v: string) => { setQRaw(v); onQuery?.(v); }, [onQuery]);

  // "/" (outside a field) or Cmd/Ctrl+K focuses this field. Capture phase + stopPropagation: the site-wide palette
  // (Cmd+K) and a board's own "/" search do not also open.
  useEffect(() => {
    setMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if (!searchHotkey(e, typing) || !input.current || input.current.offsetParent === null) return;
      e.preventDefault();
      e.stopPropagation();
      input.current.focus();
      input.current.select();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Click or tap outside closes the list.
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  // Debounced query: the server and CDN cache each distinct query (one upstream call per query, whoever types it).
  useEffect(() => {
    const s = q.trim();
    if (s.length < 2) { setRes(null); setBusy(false); return; }
    setBusy(true);
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(withBase(`/api/search?${searchParams(s, snOnly)}`), { signal: ctl.signal })
        .then((r) => r.json())
        .then((d) => { setRes({ q: s, hits: starknetOnlyHits(Array.isArray(d.hits) ? d.hits : [], snOnly), open: snOnly ? null : d.open ?? null, error: d.error }); setSel(0); setChip("auto"); })
        .catch((e) => { if (e?.name !== "AbortError") setRes({ q: s, hits: [], open: null, error: "Search did not answer. Try again." }); })
        .finally(() => { if (!ctl.signal.aborted) setBusy(false); });
    }, 200);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q, snOnly]);

  // The page's own tokens answer at once (before the server); the server's hits merge in when they land.
  const localKeys = useMemo(() => new Set((local ?? []).map((h) => `${h.chain}:${addrKey(h.address)}`)), [local]);
  const all = useMemo(() => {
    const s = q.trim();
    if (!s) return [];
    const server = res && res.q === s ? res.hits : [];
    // a STARKPerps / $STARKPAD look-alike on Starknet is never a result (a pasted address still opens its page)
    return starknetOnlyHits(rankHits(hideImpersonators(mergeHits<Hit>(server, (local ?? []) as Hit[]), (h) => (h.chain === "starknet" ? { token: h.address, symbol: h.symbol, name: h.name } : null)), s, localKeys), snOnly);
  }, [q, res, local, localKeys, snOnly]);
  const chips = useMemo(() => chainChips(all, prefer), [all, prefer]);
  const on = activeChip(chip, all, prefer);
  const shown = useMemo(() => filterByChip(all, on), [all, on]);
  // a pasted contract always has a row (unknown figures "-")
  const pasted = useMemo(() => { const p = pastedHit(q, all, res?.q === q.trim() ? res.open : null) as Hit | null; return p && snOnly && p.chain !== "starknet" ? null : p; }, [q, all, res, snOnly]);
  const hits = useMemo(() => (pasted ? [pasted, ...shown] : shown), [pasted, shown]);
  const fallback = res ? directOpen(res.q, res.open) : null;

  const go = useCallback((href: string) => {
    setOpen(false);
    setQ("");
    input.current?.blur();
    router.push(href);
  }, [router, setQ]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") { if (q) setQ(""); else { setOpen(false); input.current?.blur(); } }
    else if (e.key === "ArrowDown") { e.preventDefault(); picked.current = true; setOpen(true); setSel((i) => moveSel(i, hits.length, 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); picked.current = true; setSel((i) => moveSel(i, hits.length, -1)); }
    else if (e.key === "Enter") {
      const h = hits[sel] ?? hits[0];
      // a look-alike opens only when the user picked its row (arrows or click), never as Enter's default (audit B1)
      if (h && !picked.current && h.flags.some((f) => /look-?alike|not the official/i.test(f))) { setOpen(true); return; }
      if (h) go(h.href);
      else if (fallback && !busy) go(fallback);
    }
  };
  const picked = useRef(false);
  useEffect(() => { setSel(0); picked.current = false; }, [q]);
  // keep the highlighted row in view while arrowing through a long list
  useEffect(() => { document.getElementById(`${listId}-${sel}`)?.scrollIntoView({ block: "nearest" }); }, [sel]);

  // Empty query on STARKPad (prefer "starknet"): the pinned "Featured" suggestions ($STARKPAD, then STARKPerps), from
  // the page's own rows, with no rank (owner 2026-12-12: always at the top, labelled Featured)
  const featured = useMemo(() => (prefer === "starknet" ? featuredPins((local ?? []) as Hit[], null, (h) => h.address) : []), [prefer, local]);
  const suggest = !q.trim() && featured.length > 0;
  const showList = open && (q.trim().length > 0 || suggest);
  const lg = size === "lg";
  const waiting = busy && !hits.length;
  return (
    <div ref={box} className={clsx("relative", className, showList && "max-sm:fixed max-sm:inset-0 max-sm:z-[80] max-sm:m-0 max-sm:flex max-sm:flex-col max-sm:bg-[#08083a] max-sm:p-3")} data-terminal-search>
      <div className={clsx("flex items-center gap-2 rounded-xl border border-white/[0.1] bg-white/[0.04] px-3 transition focus-within:border-acc/50 focus-within:bg-white/[0.06]", lg ? "h-12 sm:h-14 sm:px-4" : "h-10")}>
        <Search size={lg ? 18 : 15} className="shrink-0 text-mut" />
        <input
          ref={input}
          value={q}
          onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label={placeholder}
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={showList && hits[sel] ? `${listId}-${sel}` : undefined}
          aria-autocomplete="list"
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          enterKeyHint="go"
          className={clsx("h-full min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-mut", lg ? "text-[16px]" : "text-[16px] sm:text-sm")}
          style={{ boxShadow: "none", border: 0 }}
        />
        {busy && <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-white/20 border-t-acc" aria-label="Searching" />}
        {/* the shortcut, visible: "/" (and Cmd/Ctrl+K on a keyboard computer) */}
        <kbd className="hidden shrink-0 rounded border border-white/[0.15] px-1.5 py-0.5 font-sans text-[11px] text-mut sm:inline" title={`Press / or ${mac ? "Cmd" : "Ctrl"}+K to search`} data-search-hint>/</kbd>
        {showList && <button type="button" onClick={() => { setOpen(false); input.current?.blur(); }} className="shrink-0 rounded-lg px-2 py-1 text-[13px] font-semibold text-mut sm:hidden">Close</button>}
      </div>

      {showList && (
        <div className="absolute inset-x-0 top-full z-50 mt-1.5 overflow-hidden rounded-xl border border-white/[0.1] bg-[rgb(var(--surface-strong-rgb,23_20_54))] shadow-2xl max-sm:static max-sm:mt-2 max-sm:flex max-sm:min-h-0 max-sm:flex-1 max-sm:flex-col">
          {all.length > 0 && !snOnly && (
            <div className="flex gap-1 overflow-x-auto border-b border-white/[0.07] p-1.5" role="group" aria-label="Filter by chain">
              {chips.map((c) => (
                <button key={c.key} type="button" aria-pressed={on === c.key} onClick={() => { setChip(c.key); setSel(0); input.current?.focus(); }}
                  className={clsx("flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold transition", on === c.key ? "bg-acc/15 text-acc" : "text-mut hover:bg-white/[0.05] hover:text-fg")}>
                  {c.key !== "all" && <ChainLogo chainKey={c.key} label={chainLabel(c.key)} size={12} shape="coin" />}
                  {c.key === "all" ? "All chains" : chainLabel(c.key)}
                  <span className="num opacity-60">{c.count}</span>
                </button>
              ))}
            </div>
          )}
          <ul id={listId} role="listbox" aria-label="Tokens" className="max-h-[min(60vh,460px)] overflow-y-auto p-1 max-sm:max-h-none max-sm:flex-1">
            {suggest && (<>
              <li role="presentation" className="px-2 pb-0.5 pt-1.5 text-[10.5px] font-bold uppercase tracking-wide text-[#EC796B]" data-search-featured>{FEATURED_TAG}</li>
              {featured.map((h) => <Row key={`f-${h.chain}:${h.address}`} h={h} i={-1} on={false} listId={`${listId}-featured`} onHover={() => {}} onPick={() => go(h.href)} featured />)}
            </>)}
            {res?.error && <li className="px-3 py-3 text-xs text-warn">{res.error}</li>}
            {waiting && Array.from({ length: 3 }, (_, i) => (
              <li key={`sk-${i}`} aria-hidden className="flex h-[52px] items-center gap-2.5 px-2 max-sm:h-[60px]" data-search-skeleton>
                <span className="skeleton h-8 w-8 shrink-0 rounded-full" /><span className="flex-1 space-y-1.5"><span className="skeleton block h-3 w-32 rounded" /><span className="skeleton block h-2.5 w-48 rounded" /></span>
              </li>
            ))}
            {!waiting && hits.length === 0 && !suggest && (res || q.trim().length < 2) && !res?.error && (
              <li className="px-3 py-5 text-center text-xs text-mut" data-search-empty>
                {SEARCH_EMPTY}
                {!snOnly && on !== "all" && all.length > 0 && <> <button type="button" onClick={() => setChip("all")} className="font-semibold text-acc hover:underline">Show all chains</button></>}
              </li>
            )}
            {hits.map((h, i) => <Row key={`${h.chain}:${h.address}`} h={h} i={i} on={i === sel} listId={listId} onHover={() => setSel(i)} onPick={() => go(h.href)} />)}
          </ul>
          <div className="hidden border-t border-white/[0.07] px-3 py-1.5 text-[10px] text-mut sm:block">Arrow keys to move · Enter opens the top result · Esc to close</div>
        </div>
      )}
    </div>
  );
}

function Row({ h, i, on, listId, onHover, onPick, featured = false }: { h: Hit; i: number; on: boolean; listId: string; onHover: () => void; onPick: () => void; /** a pinned "Featured" suggestion (coral edge, no rank) */ featured?: boolean }) {
  const ch = h.change24hPct ?? null;
  const sn = h.chain === "starknet";
  const r = { token: h.address, symbol: h.symbol, name: h.name };
  return (
    <li id={featured ? undefined : `${listId}-${i}`} role="option" aria-selected={on} className={featured ? "mb-1" : undefined}>
      <button type="button" tabIndex={-1} onMouseEnter={onHover} onClick={onPick}
        className={clsx("flex min-h-[52px] w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition max-sm:min-h-[60px]", featured ? "border border-[#EC796B]/40 bg-[#EC796B]/[0.05] hover:bg-[#EC796B]/[0.1]" : on ? "bg-white/[0.07]" : "hover:bg-white/[0.04]")}>
        <span className="relative shrink-0">
          <TokenAvatar src={h.logo} symbol={h.symbol} address={h.address} size={32} />
          {h.chain !== "unknown" && (
            <span className="absolute -bottom-1 -right-1 grid h-3.5 w-3.5 place-items-center overflow-hidden rounded-full bg-ink" title={chainLabel(h.chain)}>
              <ChainLogo chainKey={h.chain} label={chainLabel(h.chain)} size={12} shape="coin" />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13.5px] font-semibold text-fg">{h.name || "-"}</span>
            <bdi dir="ltr" className="shrink-0 text-[12px] text-mut">{h.symbol && h.symbol !== "-" ? `$${h.symbol}` : "-"}</bdi>
            {sn && <><VetBadges vetted={!!h.vetted} r={r} {...vetFlagsOf(h)} className="text-[8.5px]" /><LookalikePill r={r} /><EcosystemPill token={h.address} /></>}
            {!sn && h.flags.filter((f) => f.startsWith("not the official")).map((f) => <span key={f} className="shrink-0 rounded bg-red-500/20 px-1 text-[9px] font-bold uppercase text-red-300">Look-alike</span>)}
          </span>
          <span className="flex flex-wrap items-center gap-x-1.5 text-[10.5px] text-mut">
            <span>{h.chain === "unknown" ? "-" : chainLabel(h.chain)}</span>
            <span className="font-mono" title={h.address}>{shortAddr(h.address)}</span>
            <span className="num">mcap {h.mcapUsd !== null ? fmtUsdCompact(h.mcapUsd) : "-"}</span>
          </span>
        </span>
        <span className="shrink-0 text-right">
          <span className="num block text-[12.5px] font-semibold text-fg">{h.priceUsd !== null ? fmtUsd(h.priceUsd) : "-"}</span>
          <span className={clsx("num block text-[11px] font-semibold", ch === null || ch === 0 ? "text-mut" : ch > 0 ? "text-up" : "text-down")}>{fmtChange(ch)}</span>
        </span>
      </button>
    </li>
  );
}

/** Board-style rows as search hits (STARKPad's own tokens, searched instantly). */
export function localHits(rows: readonly { token: string; symbol: string; name: string; logo?: string; source: string; priceUsd: number | null; mcapUsd: number | null; liqUsd: number | null; ch24h: number | null; volUsd: number | null; txns: number | null; lpLock?: string }[], isVetted?: (token: string) => boolean): Hit[] {
  return rows.map((r) => ({
    chain: "starknet", address: r.token, name: r.name, symbol: r.symbol, logo: r.logo ?? "", priceUsd: r.priceUsd, mcapUsd: r.mcapUsd, liquidityUsd: r.liqUsd,
    vol24hUsd: r.volUsd, txns24h: r.txns, change24hPct: r.ch24h, ours: r.source === "starkpad", vetted: !!isVetted?.(r.token), ...(r.lpLock ? { lpLock: r.lpLock } : {}),
    href: `/terminal/${r.token}?chain=starknet`, flags: lookalikeOf({ token: r.token, symbol: r.symbol, name: r.name }) ? ["look-alike"] : [], score: 0,
  }));
}
