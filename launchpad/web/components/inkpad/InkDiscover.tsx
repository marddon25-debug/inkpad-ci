"use client";
// INK Launcher's Discover: every launch on the Ink pad, in INK Launcher's card and row language. One read feeds the
// whole page: the app's own token feed for Ink (/api/tokens?chain=ink-mainnet), which reads the pad's
// launches and landed trades from the chain. A figure the feed did not read prints as "-".
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { inkCoinName } from "@/lib/inkpad/coins";
import { Avatar, Skeleton } from "@/components/ui";
import { Rocket, Search } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import { fmtBps, fmtCompact, fmtUsdCompact, shortAddr } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import { ageShort } from "@/lib/tokenStats";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import { INK_SORTS, inkChangePct, inkCreated, inkFilter, inkProgressPct, inkSort, type InkSort } from "@/lib/inkpad/board";
import { inkApi, inkChain } from "./inkChain";
import { INK_GRID_GAP, InkChange, InkChip, InkProgress, InkSpark, InkStat } from "./inkBits";

type View = "grid" | "list";
const VIEW_BTN = "min-h-[32px] rounded-[10px] px-3 py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]";
const PAGE = 24;

/** A market cap in dollars when the USD reference was read, else in the unit it was read in (lib/usd.ts). */
const capOf = (t: TokenSummary) => readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol });
// 24 h change: from the token's own market read when the board has it, else from the card's price line
const changeOf = (t: TokenSummary) => { const c = (t.stats as { changePct?: number | null } | null | undefined)?.changePct; return typeof c === "number" ? c : inkChangePct(t.spark); };
const volOf = (t: TokenSummary) => (t.stats && typeof t.stats.volume24hUsd === "number" ? fmtUsdCompact(t.stats.volume24hUsd) : "-");
const holdersOf = (t: TokenSummary) => (t.stats && t.stats.holders !== null ? fmtCompact(t.stats.holders) : "-");
const ageOf = (t: TokenSummary, now: number) => ageShort(inkCreated(t), now) || "-";

const CHANGE_TITLE = "Change over the prices recorded for this token's line";

function Flags({ t }: { t: TokenSummary }) {
  const onCurve = t.mode === "CURVE" && !t.graduated;
  return (
    <>
      {onCurve && <InkChip tone="acc" title="Trading on the pad's bonding curve">Curve</InkChip>}
      {t.currentTaxBps > 0 && <InkChip tone={t.currentTaxBps > t.taxBps ? "warn" : "mut"} title="The token's own tax on a trade right now, read from the token">Tax {fmtBps(t.currentTaxBps)}</InkChip>}
    </>
  );
}

function Card({ t, now }: { t: TokenSummary; now: number }) {
  const cap = capOf(t);
  const pct = inkProgressPct(t);
  const href = inkTokenHref(t.address);
  if (!href) return null;
  return (
    <Link href={href} prefetch={false} aria-label={`${t.name} ($${t.symbol})`} className="ink-card flex h-[292px] min-w-0 flex-col rounded-[20px] p-5" data-ink-card>
      <span className="flex min-w-0 items-center gap-3">
        <Avatar address={t.address} symbol={t.symbol} logo={t.logo} size={42} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold leading-tight text-fg">{t.name || "-"}</span>
          <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-mut"><span className="truncate"><bdi dir="ltr">${t.symbol || "-"}</bdi>{t.quoteSymbol ? <span className="text-mut/70"> / {inkCoinName(t.quoteSymbol)}</span> : null}</span><Flags t={t} /></span>
        </span>
      </span>
      <span className="mt-5 flex items-center justify-between gap-2">
        <span title={cap.title || "Market cap"} className="num truncate font-display text-[22px] font-semibold leading-tight tracking-tight text-fg">{cap.text}</span>
        <InkChange pct={changeOf(t)} title={CHANGE_TITLE} />
      </span>
      <InkSpark pts={t.spark} className="mt-2 h-10 shrink-0" />
      {pct !== null ? <span className="mt-2.5 block"><InkProgress pct={pct} label={`${pct}%`} symbol={t.symbol} /></span> : null}
      <span className="mt-auto grid grid-cols-2 gap-4 border-t border-white/[0.07] pt-3">
        <InkStat k="Vol 24h" v={volOf(t)} />
        <InkStat k="Holders" v={holdersOf(t)} />
      </span>
      <span className="num flex items-center justify-between gap-2 pt-2.5 text-[11.5px] leading-[18px] text-mut/80"><span className="truncate">{shortAddr(t.address)}</span><span className="shrink-0">{ageOf(t, now)}</span></span>
    </Link>
  );
}

function Row({ t, now }: { t: TokenSummary; now: number }) {
  const cap = capOf(t);
  const href = inkTokenHref(t.address);
  if (!href) return null;
  return (
    <Link href={href} prefetch={false} aria-label={`${t.name} ($${t.symbol})`} className="ink-card grid min-h-[60px] grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-center gap-3 rounded-xl px-3 py-2 sm:grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))_56px] sm:px-4" data-ink-row>
      <span className="flex min-w-0 items-center gap-3">
        <Avatar address={t.address} symbol={t.symbol} logo={t.logo} size={34} />
        <span className="min-w-0">
          <span className="block truncate text-[14px] font-semibold leading-tight text-fg">{t.name || "-"}</span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11.5px] leading-4 text-mut"><bdi dir="ltr" className="truncate">${t.symbol || "-"}</bdi><Flags t={t} /></span>
        </span>
      </span>
      <span className="num truncate text-right text-[14px] font-semibold text-fg sm:text-left" title={cap.title || "Market cap"}>{cap.text}</span>
      <span className="num hidden truncate text-[13px] text-fg/90 sm:block">{volOf(t)}</span>
      <span className="num hidden truncate text-[13px] text-fg/90 sm:block">{holdersOf(t)}</span>
      <span className="hidden sm:block"><InkChange pct={changeOf(t)} title={CHANGE_TITLE} /></span>
      <span className="num hidden truncate text-right text-[12px] text-mut sm:block">{ageOf(t, now)}</span>
    </Link>
  );
}

/** The full board on the home, under the Trending carousel (components/inkpad/InkHome.tsx): search, order, grid or
 *  list. Before the first launch, and when the feed did not answer, it says so. */
export function InkDiscover() {
  const cfg = inkChain();
  const { data, error } = usePoll<{ tokens: TokenSummary[]; error?: string }>(cfg ? inkApi.tokens() : null, { every: 15_000, persist: true });
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<InkSort>("new");
  const [view, setView] = useState<View>("grid");
  const [shown, setShown] = useState(PAGE);
  // "now" for ages: set after mount (the server and the first client render agree), then once a minute
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000));
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 60_000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => { setShown(PAGE); }, [q, sort, view]);

  // the card figures the token list does not carry (24 h volume and change, holders, launch time): /api/ink-board
  const board = usePoll<{ stats: Record<string, { volume24hUsd: number | null; holders: number | null; createdAt: number | null; changePct: number | null }> }>(cfg ? withBase("/api/ink-board") : null, { every: 20_000, persist: true });
  const tokens = useMemo(() => {
    const list = data?.tokens ?? null;
    const st = board.data?.stats;
    if (!list || !st) return list;
    return list.map((t) => { const x = st[t.address.toLowerCase()]; return x ? ({ ...t, stats: { ...(t.stats ?? {}), ...x } as unknown as TokenSummary["stats"] } as TokenSummary) : t; });
  }, [data?.tokens, board.data?.stats]);
  const list = useMemo(() => (tokens ? inkSort(inkFilter(tokens, q), sort) : null), [tokens, q, sort]);
  const failed = !tokens && !!error;
  const none = !!tokens && tokens.length === 0;

  return (
    <div className="space-y-4" data-ink-board>
      <label className="relative block">
        <span className="sr-only">Search tokens</span>
        <Search size={17} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-mut" />
        <input className="input ink-search h-[52px] w-full !rounded-2xl !pl-11 text-[15px]" type="search" inputMode="search" autoComplete="off" spellCheck={false} placeholder="Search any token by name, ticker or address" value={q} onChange={(e) => setQ(e.target.value.slice(0, 80))} />
      </label>

      <div className="ink-panel space-y-6 rounded-[24px] p-3.5 sm:p-6">
        {(none || failed) && (
          <div className="ink-card ink-empty flex min-w-0 flex-col items-center justify-center rounded-[22px] px-6 py-12 text-center" data-ink-empty>
            {failed ? (
              <p role="alert" className="text-sm text-mut">Could not read the launches from {INKPAD.chainLabel}. Retrying.</p>
            ) : (
              <>
                <p className="font-display text-[19px] font-semibold text-fg sm:text-[22px]">No token has launched on {INKPAD.name} yet.</p>
                <p className="mx-auto mt-2 max-w-md text-[13px] leading-relaxed text-mut">The pad is live on {INKPAD.chainLabel}. The first launch will appear here as soon as its transaction lands.</p>
                <Link href="/ink/launch" prefetch={false} className="btn-primary mt-5 min-h-[44px] px-5 text-[14px]"><Rocket size={16} /> Launch the first token</Link>
              </>
            )}
          </div>
        )}

        {!none && !failed && (
          <section className="space-y-4" aria-labelledby="ink-board">
            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
              <h2 id="ink-board" className="sr-only">Tokens</h2>
              <div className="-mx-1 flex min-w-0 max-w-full gap-1.5 overflow-x-auto px-1 text-[13px] font-semibold [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="group" aria-label="Order">
                {INK_SORTS.map((s) => (
                  <button key={s.k} type="button" aria-pressed={sort === s.k} onClick={() => setSort(s.k)}
                    className={clsx("ink-pill inline-flex min-h-[36px] shrink-0 items-center whitespace-nowrap rounded-full px-4 py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]", sort === s.k ? "text-fg" : "text-mut hover:text-fg")}>
                    {s.label}
                  </button>
                ))}
              </div>
              <span className="ml-auto flex items-center gap-0.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-0.5 text-xs font-semibold" role="group" aria-label="View">
                <button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")} className={clsx(VIEW_BTN, view === "grid" ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>Grid</button>
                <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")} className={clsx(VIEW_BTN, view === "list" ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>List</button>
              </span>
            </div>

            {tokens && error ? <p role="status" className="text-[11.5px] text-mut">The list could not be refreshed just now. Showing the last read.</p> : null}
            {/* a count only for a search (how many matched), never a platform total */}
            {list && q.trim() ? <p className="num text-[12px] leading-5 text-mut" role="status" data-ink-matches>{list.length} {list.length === 1 ? "match" : "matches"}</p> : null}

            {!list ? (
              view === "grid"
                ? <div className={clsx("grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5", INK_GRID_GAP)}>{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-[292px] rounded-[20px]" />)}</div>
                : <div className="space-y-2">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-[60px] rounded-xl" />)}</div>
            ) : list.length === 0 ? (
              <p className="py-10 text-center text-sm text-mut">No token matches that search.</p>
            ) : view === "grid" ? (
              <div className={clsx("grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5", INK_GRID_GAP)} data-ink-cards>
                {list.slice(0, shown).map((t) => <Card key={t.address} t={t} now={now} />)}
              </div>
            ) : (
              <div className="space-y-2" data-ink-rows>
                <div className="hidden grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))_56px] gap-3 px-4 text-[11px] leading-4 text-mut sm:grid" aria-hidden>
                  <span>Token</span><span>Market cap</span><span>Vol 24h</span><span>Holders</span><span>Change</span><span className="text-right">Age</span>
                </div>
                {list.slice(0, shown).map((t) => <Row key={t.address} t={t} now={now} />)}
              </div>
            )}
            {list && list.length > shown && (
              <div className="text-center"><button type="button" onClick={() => setShown((n) => n + PAGE)} className="btn-ghost min-h-[40px] !px-5 !text-[13px] [@media(pointer:coarse)]:min-h-[44px]">Show more <span className="num text-mut">({list.length - shown})</span></button></div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
