"use client";

// INK Launcher's trading terminal: the token list on the left, and the picked token's chart, trades and trade box
// beside it (the same parts as its own page: components/inkpad/InkTokenPage.tsx). Picking a token changes the view
// without leaving the page; the address is kept in ?t= so the view can be linked to.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { Skeleton } from "@/components/ui";
import { CaretDown, Search } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import { fmtUsdCompact } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import { inkChangePct, type InkSort } from "@/lib/inkpad/board";
import { INK_TERMINAL_SORTS, inkTerminalPick, inkTerminalView } from "@/lib/inkpad/terminal";
import { INKPAD } from "@/lib/inkpad/site";
import { inkApi, inkChain } from "./inkChain";
import { InkChange } from "./inkBits";
import { InkFace } from "./InkToken";
import { InkTokenPage } from "./InkTokenPage";

type Stat = { volume24hUsd: number | null; holders: number | null; createdAt: number | null; changePct: number | null };

export function InkTerminal() {
  const cfg = inkChain();
  const { data, error } = usePoll<{ tokens: TokenSummary[] }>(cfg ? inkApi.tokens() : null, { every: 15_000, persist: true });
  const board = usePoll<{ stats: Record<string, Stat> }>(cfg ? withBase("/api/ink-board") : null, { every: 20_000, persist: true });
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<InkSort>("volume");
  const [asked, setAsked] = useState("");
  const [listOpen, setListOpen] = useState(false); // phones: the list is folded away under the picked token
  useEffect(() => { setAsked(inkTerminalPick(new URLSearchParams(window.location.search).get("t"))); }, []);

  const tokens = useMemo(() => {
    const list = data?.tokens ?? null;
    const st = board.data?.stats;
    if (!list || !st) return list;
    return list.map((t) => { const x = st[t.address.toLowerCase()]; return x ? ({ ...t, stats: { ...(t.stats ?? {}), ...x } as unknown as TokenSummary["stats"] } as TokenSummary) : t; });
  }, [data?.tokens, board.data?.stats]);
  const view = useMemo(() => inkTerminalView(tokens, q, sort, asked), [tokens, q, sort, asked]);

  const pick = (address: string) => {
    const a = address.toLowerCase();
    setAsked(a);
    setListOpen(false);
    const u = new URL(window.location.href);
    u.searchParams.set("t", a);
    window.history.replaceState(null, "", u.toString());
  };
  if (!cfg) return null;
  const open = view.open;
  const openTok = tokens?.find((t) => t.address.toLowerCase() === open) ?? null;

  return (
    <div className="grid gap-4 lg:grid-cols-[272px_minmax(0,1fr)]" data-ink-terminal={open || "none"}>
      <aside className="ink-panel min-w-0 self-start p-3 lg:sticky lg:top-[84px]" aria-label="Tokens">
        <button type="button" className="flex min-h-[44px] w-full items-center gap-3 rounded-xl pl-2 text-left lg:hidden" aria-expanded={listOpen} onClick={() => setListOpen((v) => !v)} data-ink-term-toggle>
          <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-fg">{openTok ? `$${openTok.symbol}` : "Tokens"}</span>
          <span className="shrink-0 text-[12.5px] font-semibold text-acc">{listOpen ? "Hide list" : "All tokens"}</span>
          <span className="ink-fold-dot" aria-hidden><CaretDown size={17} /></span>
        </button>
        <div className={clsx("space-y-3 lg:block", listOpen ? "mt-3 block" : "hidden")}>
          <label className="relative block">
            <span className="sr-only">Search tokens</span>
            <Search size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-mut" />
            <input className="input ink-search w-full !pl-10 text-[13.5px]" placeholder="Token or address" autoComplete="off" spellCheck={false} value={q} onChange={(e) => setQ(e.target.value)} data-ink-term-search />
          </label>
          <div className="lq-pick lq-pick-tabs" role="group" aria-label="Sort tokens" style={{ "--n": INK_TERMINAL_SORTS.length, "--at": INK_TERMINAL_SORTS.findIndex((s) => s.k === sort) } as React.CSSProperties}>
            {INK_TERMINAL_SORTS.map((s) => <button key={s.k} type="button" aria-pressed={sort === s.k} onClick={() => setSort(s.k)}>{s.label}</button>)}
          </div>
          <div className="max-h-[52svh] space-y-1 overflow-y-auto lg:max-h-[calc(100svh-250px)]" data-ink-term-list>
            {!tokens ? (
              error ? <p role="alert" className="px-2 py-4 text-[12.5px] text-mut">The tokens could not be read just now. Retrying.</p>
                : Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[52px] rounded-xl" />)
            ) : view.rows.length === 0 ? (
              <p className="px-2 py-4 text-[12.5px] text-mut">{tokens.length === 0 ? "No token has launched yet." : "No token matches."}</p>
            ) : view.rows.map((t) => {
              const a = t.address.toLowerCase();
              const cap = readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol });
              const st = t.stats as unknown as Partial<Stat> | null | undefined;
              const change = typeof st?.changePct === "number" ? st.changePct : inkChangePct(t.spark);
              return (
                <button key={a} type="button" onClick={() => pick(a)} aria-current={a === open ? "true" : undefined} data-ink-term-row={a}
                  data-fill
                  className={clsx("tap lq-own lq-own-slim flex w-full min-w-0 items-center gap-2.5 text-left", a === open && "lq-own-on")}>
                  <InkFace address={t.address} symbol={t.symbol} logo={t.logo} size={36} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] font-semibold leading-tight text-fg"><bdi dir="ltr">${t.symbol || "-"}</bdi></span>
                    <span className="num mt-0.5 block truncate text-[11.5px] leading-4 text-mut">Vol {typeof st?.volume24hUsd === "number" ? fmtUsdCompact(st.volume24hUsd) : "-"}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span key={cap.text} className="lq-num lq-roll block text-[15px] leading-tight" title={cap.title || "Market cap"}>{cap.text}</span>
                    <InkChange pct={change} title="Price change over 24 hours" className="!bg-transparent !px-0 !py-0 !text-[11px]" />
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </aside>
      <div className="min-w-0">
        {open ? <InkTokenPage key={open} address={open} embedded />
          : tokens && tokens.length === 0 ? <div className="ink-panel p-8 text-center text-[14px] text-mut">No token has launched on {INKPAD.name} yet.</div>
          : <div className="space-y-4" aria-busy="true"><Skeleton className="h-[72px] w-full rounded-2xl" /><Skeleton className="h-[460px] w-full rounded-2xl" /></div>}
      </div>
    </div>
  );
}
