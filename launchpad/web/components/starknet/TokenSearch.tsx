"use client";
// The Discover search box (2026-12-07): finds ANY Starknet coin, not only the board's rows. Board matches first, then
// "All Starknet tokens" (AVNU's ~2,500, via /api/starknet/route?starknet=1&q=), then a pasted contract checked on chain
// (/api/starknet/token-check) before its page opens. Rules in lib/starknet/tokenSearch.ts: full address on every row,
// unverified / look-alike tokens marked, a ticker alone never picks a token.
// UX pass: recent tokens on focus, "/" to focus, Escape clears, the matched text and the address ends emphasised,
// the token page warmed when a row is picked (arrow keys / press), never on hover.
import { EcosystemPill } from "./EcosystemPill";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { prefetch } from "@/lib/client/poll";
import { fmtPrice, fmtUsdCompact } from "@/lib/format";
import { TokenAvatar } from "@/components/TokenAvatar";
import { VetBadges } from "./VetBadges";
import { vetLookup } from "@/lib/starknet/vetting";
import { boardHits, enterAction, flagLookalikes, hideImpersonators, makeCache, mergeHits, normQuery, parseFelt, partialFelt, pushRecent, readRecent, splitMatch, type BoardLike, type ListLike, type SearchHit, type Trust } from "@/lib/starknet/tokenSearch";

const DEBOUNCE_MS = 180;
const RECENT_KEY = "starkpad.sn-search-recent.v1";
const listCache = makeCache<ListLike[]>(60_000, 80);
const checkCache = makeCache<{ ok: true; hit: SearchHit } | { ok: false; error: string }>(120_000, 50);
const tokenHref = (a: string) => `/terminal/${a}?chain=starknet`;

const BADGE: Record<Trust, { label: string; cls: string; title: string }> = {
  verified: { label: "Verified", cls: "bg-emerald-400/15 text-emerald-300", title: "On AVNU's verified list, or a core Starknet token" },
  starkpad: { label: "STARKPad", cls: "bg-[#EC796B]/20 text-[#EC796B]", title: "Launched on STARKPad" },
  listed: { label: "Listed", cls: "bg-white/[0.08] text-mut", title: "On another Starknet launchpad's board" },
  unverified: { label: "Unverified", cls: "bg-amber-400/15 text-amber-300", title: "Not verified or listed anywhere STARKPad reads. Check the full address." },
};

/** The token page's data, fetched ahead of the click (a picked row only: hovering never starts a server read). */
const warmed = new Set<string>();
function warmToken(a: string, router: ReturnType<typeof useRouter>) {
  if (warmed.has(a)) return;
  warmed.add(a);
  prefetch(withBase(`/api/terminal/${a}?chain=starknet`), { persist: true });
  router.prefetch(tokenHref(a));
}

export function TokenSearch({ rows, q, onQ, className, vetted }: { rows: readonly BoardLike[] | null; q: string; onQ: (q: string) => void; className?: string; /** the board's vetted map: team badges on hits */ vetted?: Record<string, { note?: string }> | null }) {
  const router = useRouter();
  // team-vetted hits (badges hidden by look-alike or a board row's "not effectively locked")
  const isVet = useMemo(() => vetLookup(vetted), [vetted]);
  const lockOf = useMemo(() => { const m = new Map<string, string>(); for (const r of rows ?? []) { const l = (r as { lpLock?: string }).lpLock; if (l) { try { m.set(BigInt(r.token).toString(16), l); } catch { /* */ } } } return m; }, [rows]);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  // The picked row is kept by ADDRESS: when the full list lands or the board refreshes, the rows reorder and an index
  // would slide another token under the highlight (audit 2026-12-07 #2).
  const [activeAddr, setActiveAddr] = useState("");
  /** `failed`: the full list didn't answer; Enter then never picks by the top row (audit #4) */
  const [list, setList] = useState<{ q: string; tokens: ListLike[]; failed?: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState<{ kind: "busy" | "err" | "info"; text: string } | null>(null);
  const [recent, setRecent] = useState<SearchHit[]>([]);
  const abort = useRef<AbortController | null>(null);
  /** the contract check that is current: an older one finishing late never navigates (paste A, then B) */
  const checking = useRef("");
  const listId = "sn-search-list";

  const s = normQuery(q);
  const felt = parseFelt(q);

  useEffect(() => {
    try { setRecent(readRecent(JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]"))); } catch { /* private mode */ }
    // "/" focuses the search from anywhere on the page (not while typing in another field)
    const onSlash = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      input.current?.focus();
    };
    window.addEventListener("keydown", onSlash);
    return () => window.removeEventListener("keydown", onSlash);
  }, []);

  // Full-list search, debounced and cached; an address skips it (the chain check answers that).
  useEffect(() => {
    setActiveAddr("");
    // a check for another address (or none) is no longer current: its late answer is dropped (audit #1)
    if (checking.current !== felt) checking.current = "";
    if (!felt) setNote(null);
    abort.current?.abort();
    if (!s || felt || s.length < 2) { setLoading(false); return; }
    const hit = listCache.get(s);
    if (hit) { setList({ q: s, tokens: hit }); setLoading(false); return; }
    setLoading(true);
    const t = setTimeout(() => {
      const ac = new AbortController();
      abort.current = ac;
      fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(s)}`), { signal: ac.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((j: { tokens?: ListLike[] }) => {
          const tokens = Array.isArray(j?.tokens) ? j.tokens.slice(0, 40) : [];
          listCache.set(s, tokens);
          setList({ q: s, tokens });
        })
        .catch((e) => { if ((e as Error)?.name !== "AbortError") setList({ q: s, tokens: [], failed: true }); })
        .finally(() => { if (!ac.signal.aborted) setLoading(false); });
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [s, felt]);

  const showRecent = !s && recent.length > 0;
  const hits: SearchHit[] = useMemo(() => {
    if (felt) return partialFelt(q) ? flagLookalikes(boardHits(rows ?? [], s, 6)) : []; // "0x4718": board rows by address too (audit #10)
    if (!s) return flagLookalikes(hideImpersonators(recent, (h) => ({ token: h.address, symbol: h.symbol, name: h.name })));
    const b = boardHits(rows ?? [], s, 6);
    return mergeHits(b, list?.q === s ? list.tokens : [], 20, s);
  }, [rows, s, felt, list, recent, q]);
  /** the query the shown hits fully answer (board + full list); a failed list answers nothing */
  const hitsFor = list?.q === s && !loading && !list.failed ? s : s.length < 2 ? s : "";
  const active = activeAddr ? hits.findIndex((h) => h.address === activeAddr) : -1;

  // A row picked with the arrow keys: its page starts loading before Enter.
  useEffect(() => {
    if (!activeAddr || active < 0) return;
    document.getElementById(`sn-search-${active}`)?.scrollIntoView({ block: "nearest" });
    warmToken(activeAddr, router);
  }, [activeAddr]); // eslint-disable-line react-hooks/exhaustive-deps

  function remember(h: SearchHit) {
    setRecent((r) => {
      const n = pushRecent(r, h);
      try { localStorage.setItem(RECENT_KEY, JSON.stringify(n)); } catch { /* private mode */ }
      return n;
    });
  }

  async function openContract(a: string) {
    checking.current = a;
    const known = (rows ?? []).find((r) => parseFelt(r.token) === a);
    const c = checkCache.get(a);
    if (c?.ok) return go(c.hit);
    if (c && !c.ok) return setNote({ kind: "err", text: c.error });
    setNote({ kind: "busy", text: "Checking the contract on Starknet…" });
    router.prefetch(tokenHref(a)); // the page's code only: its data is read once the contract is known to be a token
    const fallback: SearchHit | null = known ? { ...boardHits([known], known.symbol, 1)[0] } : null;
    try {
      const r = await fetch(withBase(`/api/starknet/token-check?address=${a}`));
      const j = await r.json().catch(() => ({}));
      if (checking.current !== a) return; // another address (or text) since: this answer is stale
      if (r.ok && j?.token) {
        const hit: SearchHit = { address: a, symbol: String(j.token.symbol ?? ""), name: String(j.token.name ?? ""), logo: typeof j.logo === "string" ? j.logo : "", trust: (["verified", "starkpad", "listed"].includes(j.trust) ? j.trust : "unverified") as Trust, priceUsd: null, liqUsd: null, mcapUsd: null, group: "all", lookalike: false };
        checkCache.set(a, { ok: true, hit });
        return go(hit);
      }
      if (r.status === 400 || r.status === 404) {
        const error = j?.error || "That address is not a token contract on Starknet.";
        if (j?.reason !== "not-deployed") checkCache.set(a, { ok: false, error }); // (a launch seconds old: ask again next time)
        return setNote({ kind: j?.reason === "not-deployed" ? "info" : "err", text: error });
      }
      // The chain couldn't be asked: a token already on the board still opens (its page reads it again).
      if (fallback) return go(fallback);
      setNote({ kind: "err", text: r.status === 429 ? "Too many checks in a minute. Wait a moment, then try again." : j?.error || "Couldn't reach Starknet to check this contract. Try again." });
    } catch {
      if (checking.current !== a) return;
      if (fallback) return go(fallback);
      setNote({ kind: "err", text: "Couldn't reach Starknet to check this contract. Try again." });
    }
  }
  function go(h: SearchHit) {
    checking.current = "";
    setNote(null);
    setOpen(false);
    remember(h);
    input.current?.blur();
    router.push(tokenHref(h.address));
  }
  const byAddress = (a: string) => hits.find((h) => h.address === a);

  function onKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!hits.length) return;
      e.preventDefault();
      setOpen(true);
      const i = active;
      const n = e.key === "ArrowDown" ? (i + 1) % hits.length : i <= 0 ? hits.length - 1 : i - 1;
      setActiveAddr(hits[n].address);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0 && (!s || felt)) { go(hits[active]); return; } // a recent token / a board row of a typed address, picked with the arrows
      if (!s) return;
      const act = enterAction(q, hits, active, hitsFor);
      if (act.kind === "check") void openContract(act.address);
      else if (act.kind === "open") go(byAddress(act.address)!);
      else if (act.kind === "choose") { setNote({ kind: "info", text: act.reason }); setActiveAddr(""); setOpen(true); }
      else if (loading) setNote({ kind: "busy", text: "Still searching…" });
      else if (list?.q === s && list.failed) setNote({ kind: "info", text: "The full token list didn't load. Pick a row with the arrow keys or tap it." });
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (open && (s || showRecent)) { setOpen(false); setActiveAddr(""); } else if (q) onQ("");
    }
  }

  const show = open && (!!s || showRecent);
  return (
    <div className={clsx("relative", className)} data-token-search>
      <input ref={input} type="search" className="input w-full scroll-mt-20 py-1.5 pr-8 text-xs" placeholder="Search name, ticker or contract address" aria-label="Search Starknet tokens"
        role="combobox" aria-expanded={show} aria-controls={listId} aria-autocomplete="list" aria-activedescendant={show && active >= 0 ? `sn-search-${active}` : undefined}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} enterKeyHint="go"
        value={q} onChange={(e) => { onQ(e.target.value); setOpen(true); }} onFocus={(e) => { setOpen(true); if (window.innerWidth < 768) { const el = e.currentTarget; setTimeout(() => el.scrollIntoView({ block: "start", behavior: "smooth" }), 50); } }} onBlur={() => setTimeout(() => setOpen(false), 150)} onKeyDown={onKey}
        onPaste={(e) => {
          // A pasted contract goes straight to its page (after the on-chain check).
          const a = parseFelt(e.clipboardData.getData("text"));
          if (a) { e.preventDefault(); onQ(a); setOpen(true); void openContract(a); }
        }} />
      {!q && <kbd aria-hidden className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-white/[0.12] px-1.5 text-[10px] text-mut sm:block">/</kbd>}
      {show && (
        <div id={listId} role="listbox" aria-label="Search results" className="absolute inset-x-0 top-full z-30 mt-1 max-h-[min(60vh,520px)] overflow-y-auto overscroll-contain rounded-xl border border-white/[0.1] bg-[#0c0c4f] p-1 shadow-2xl shadow-black/40 sm:min-w-[460px]">
          {note && <p role={note.kind === "err" ? "alert" : "status"} data-search-note={note.kind} className={clsx("mx-1 my-1 rounded-lg px-2 py-2 text-[11.5px]", note.kind === "err" ? "bg-red-500/10 text-down" : note.kind === "info" ? "bg-amber-400/10 text-amber-200" : "text-mut")}>{note.text}</p>}
          {felt ? (
            <button type="button" role="option" id="sn-search-contract" aria-selected={active < 0} onMouseDown={(e) => e.preventDefault()} onClick={() => void openContract(felt)} data-search-contract
              className="block min-h-[48px] w-full rounded-lg px-2 py-2 text-left hover:bg-white/[0.05]">
              <span className="block text-[12px] font-semibold">Open contract</span>
              <Addr a={felt} />
              <span className="block text-[10.5px] text-mut">Checked on Starknet first. Press Enter or tap.</span>
            </button>
          ) : null}
          {(!felt || hits.length > 0) && (<>
            {hits.map((h, i) => (<div key={h.address}>
              {(i === 0 || hits[i - 1].group !== h.group) && <p className="px-2 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-mut">{!s ? "Recent" : h.group === "board" ? "On the board" : "All Starknet tokens"}</p>}
              <Hit h={h} i={i} q={s} active={i === active} onPick={() => go(h)} onPress={() => warmToken(h.address, router)} vet={isVet(h.address)} lpLock={(() => { try { return lockOf.get(BigInt(h.address).toString(16)); } catch { return undefined; } })()} />
            </div>))}
            {!hits.length && !loading && s.length >= 2 && list?.q === s && <p className="px-2 py-4 text-center text-[11.5px] text-mut">No Starknet token matches &ldquo;{q.trim()}&rdquo;. Paste its contract address to open it.</p>}
            {loading && <div className="space-y-1 p-1" data-search-loading aria-label="Searching all Starknet tokens">{[0, 1, 2].map((k) => <div key={k} className="skeleton h-11 rounded-lg" />)}</div>}
            {list?.q === s && list.failed && !loading && <p className="px-2 py-1.5 text-[10.5px] text-amber-200" data-search-failed>The full Starknet token list didn&apos;t load. Showing board matches only.</p>}
            {s && s.length < 2 && !hits.length && <p className="px-2 py-2 text-[11px] text-mut">Type 2+ letters, or paste a contract address.</p>}
          </>)}
          <p className="border-t border-white/[0.06] px-2 pb-1 pt-1.5 text-[10px] leading-snug text-mut">Anyone can copy a name or ticker. Check the contract address; <span className="text-emerald-300">Verified</span> = AVNU&apos;s verified list.</p>
        </div>
      )}
    </div>
  );
}

/** The full address, its first 6 and last 6 hex digits emphasised (where look-alike contracts differ first). */
function Addr({ a }: { a: string }) {
  return (
    <span className="block break-all font-mono text-[10px] leading-snug text-mut" data-full-address>
      <span className="text-fg/90">{a.slice(0, 8)}</span>{a.slice(8, -6)}<span className="text-fg/90">{a.slice(-6)}</span>
    </span>
  );
}

function Mark({ text, q }: { text: string; q: string }) {
  const [a, m, b] = splitMatch(text, q);
  return <>{a}{m && <mark className="rounded-sm bg-[#EC796B]/25 text-inherit">{m}</mark>}{b}</>;
}

function Hit({ h, i, q, active, onPick, onPress, vet, lpLock }: { h: SearchHit; i: number; q: string; active: boolean; onPick: () => void; onPress: () => void; vet?: { note?: string } | null; lpLock?: string }) {
  const b = BADGE[h.trust];
  const stat = h.priceUsd !== null ? fmtPrice(h.priceUsd) : h.liqUsd !== null ? `${fmtUsdCompact(h.liqUsd)} liq` : h.mcapUsd !== null ? `${fmtUsdCompact(h.mcapUsd)} mcap` : "-";
  // (hover only highlights: a row resting under the pointer is never what Enter opens - only arrows or a tap pick one;
  //  the press itself warms the page, ~100 ms before the click lands)
  return (
    <button type="button" id={`sn-search-${i}`} role="option" aria-selected={active} data-search-hit={h.group} data-trust={h.trust} data-lookalike={h.lookalike || undefined}
      onMouseDown={(e) => e.preventDefault()} onPointerDown={onPress} onClick={onPick}
      className={clsx("flex min-h-[48px] w-full items-start gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors", active ? "bg-white/[0.09] ring-1 ring-inset ring-white/[0.12]" : "hover:bg-white/[0.045]", h.lookalike && "border-l-2 border-red-400/60")}>
      <TokenAvatar src={h.logo} symbol={h.symbol} address={h.address} size={30} square className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1 text-[12.5px] font-bold">
          <bdi dir="ltr" className="truncate">$<Mark text={h.symbol || "?"} q={q} /></bdi>
          <span title={b.title} className={clsx("rounded px-1 text-[9px] font-semibold", b.cls)}>{b.label}</span>
          {h.lookalike && <span title="Same ticker as a verified token, but a different contract" className="rounded bg-red-500/20 px-1 text-[9px] font-bold text-red-300">Look-alike</span>}
          <VetBadges vetted={!!vet} note={vet?.note} r={{ token: h.address, symbol: h.symbol, name: h.name }} lookalike={h.lookalike || undefined} lpLock={lpLock} />
          <EcosystemPill token={h.address} />
          <span className="min-w-0 truncate text-[11px] font-normal text-mut"><Mark text={h.name} q={q} /></span>
        </span>
        <Addr a={h.address} />
      </span>
      <span className="num shrink-0 pt-0.5 text-right text-[11.5px]">{stat}</span>
    </button>
  );
}
