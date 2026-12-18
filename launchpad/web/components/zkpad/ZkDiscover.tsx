"use client";
// ZKPad's Discover: every launch on the ZKsync Era pad, in STARKPad's card and row language. One read feeds the
// whole page: the app's own token feed for ZKsync Era (/api/tokens?chain=zksync-mainnet), which reads the pad's
// launches and landed trades from the chain. A figure the feed did not read prints as "-".
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { Avatar, Skeleton } from "@/components/ui";
import { Rocket, Search } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import { fmtBps, fmtCompact, fmtUsdCompact, shortAddr } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import { ageShort } from "@/lib/tokenStats";
import { v2DexName } from "@/lib/chains";
import { formatWei } from "@/lib/curveCustom";
import { ZKPAD, zkTokenHref } from "@/lib/zkpad/site";
import { ZK_SORTS, zkCreated, zkFilter, zkProgressPct, zkSort, type ZkSort } from "@/lib/zkpad/board";
import { zkApi, zkChain } from "./zkChain";
import { useZkPadFacts } from "./useZkPad";
import { ZK_GRID_GAP, ZK_TITLE, ZkChip, ZkFigure, ZkProgress, ZkSpark, ZkStat } from "./zkBits";

type View = "grid" | "list";
const VIEW_BTN = "min-h-[32px] rounded-[10px] px-3 py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]";
const PAGE = 24;

/** A market cap in dollars when the USD reference was read, else in the unit it was read in (lib/usd.ts). */
const capOf = (t: TokenSummary) => readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol });
const volOf = (t: TokenSummary) => (t.stats ? fmtUsdCompact(t.stats.volume24hUsd) : "-");
const holdersOf = (t: TokenSummary) => (t.stats && t.stats.holders !== null ? fmtCompact(t.stats.holders) : "-");
const ageOf = (t: TokenSummary, now: number) => ageShort(zkCreated(t), now) || "-";
/** Where a token trades once it is off the curve: a graduated curve's v2 pair, or a pool launch's own v3 pool. */
const venueOf = (t: TokenSummary, curveVenue: string) => (t.mode === "CURVE" ? curveVenue : "Uniswap v3");

function Flags({ t, venue: curveVenue }: { t: TokenSummary; venue: string }) {
  const onCurve = t.mode === "CURVE" && !t.graduated;
  const venue = venueOf(t, curveVenue);
  return (
    <>
      <ZkChip tone={onCurve ? "acc" : "up"} title={onCurve ? "Trading on the pad's bonding curve" : `Trading on ${venue}`}>{onCurve ? "Curve" : t.mode === "CURVE" ? "Graduated" : "Pool"}</ZkChip>
      {t.currentTaxBps > 0 && <ZkChip tone={t.currentTaxBps > t.taxBps ? "warn" : "mut"} title="The token's own tax on a trade right now, read from the token">Tax {fmtBps(t.currentTaxBps)}</ZkChip>}
    </>
  );
}

function Card({ t, now, venue }: { t: TokenSummary; now: number; venue: string }) {
  const cap = capOf(t);
  const pct = zkProgressPct(t);
  const href = zkTokenHref(t.address);
  if (!href) return null;
  return (
    <Link href={href} prefetch={false} aria-label={`${t.name} ($${t.symbol})`} className="zk-card flex h-[332px] min-w-0 flex-col rounded-2xl p-5" data-zk-card>
      <span className="flex min-w-0 items-center gap-3">
        <Avatar address={t.address} symbol={t.symbol} logo={t.logo} size={44} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold leading-tight text-fg">{t.name || "-"}</span>
          <span className="mt-1 block truncate text-[12px] leading-4 text-mut"><bdi dir="ltr">${t.symbol || "-"}</bdi>{t.quoteSymbol ? <span className="text-mut/70"> / {t.quoteSymbol}</span> : null}</span>
        </span>
      </span>
      <span className="mt-3 flex min-h-[20px] min-w-0 flex-wrap items-center gap-1.5"><Flags t={t} venue={venue} /></span>
      <span className="mt-3 flex items-center justify-between gap-2">
        <span title={cap.title || "Market cap"} className="num truncate font-display text-[22px] font-semibold leading-tight tracking-tight text-fg">{cap.text}</span>
        <span className="text-[11px] text-mut">Market cap</span>
      </span>
      <ZkSpark pts={t.spark} className="mt-2 h-9 shrink-0" />
      <span className="mt-2.5 block min-h-[30px]">
        {pct !== null ? <ZkProgress pct={pct} label={`${pct}%`} symbol={t.symbol} /> : <span className="block text-[11.5px] leading-[18px] text-mut">Trading on {venueOf(t, venue)}</span>}
      </span>
      <span className="mt-3 grid grid-cols-2 gap-4 border-t border-white/[0.07] pt-3">
        <ZkStat k="Vol 24h" v={volOf(t)} />
        <ZkStat k="Holders" v={holdersOf(t)} />
      </span>
      <span className="num mt-auto flex items-center justify-between gap-2 pt-2 text-[11.5px] leading-[18px] text-mut/80"><span className="truncate">{shortAddr(t.address)}</span><span className="shrink-0">{ageOf(t, now)}</span></span>
    </Link>
  );
}

function Row({ t, now, venue }: { t: TokenSummary; now: number; venue: string }) {
  const cap = capOf(t);
  const pct = zkProgressPct(t);
  const href = zkTokenHref(t.address);
  if (!href) return null;
  return (
    <Link href={href} prefetch={false} aria-label={`${t.name} ($${t.symbol})`} className="zk-card grid min-h-[64px] grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-center gap-3 rounded-xl px-3 py-2.5 sm:grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))_56px] sm:px-4" data-zk-row>
      <span className="flex min-w-0 items-center gap-3">
        <Avatar address={t.address} symbol={t.symbol} logo={t.logo} size={36} />
        <span className="min-w-0">
          <span className="block truncate text-[14px] font-semibold leading-tight text-fg">{t.name || "-"}</span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11.5px] leading-4 text-mut"><bdi dir="ltr" className="truncate">${t.symbol || "-"}</bdi><Flags t={t} venue={venue} /></span>
        </span>
      </span>
      <span className="num truncate text-right text-[14px] font-semibold text-fg sm:text-left" title={cap.title || "Market cap"}>{cap.text}</span>
      <span className="num hidden truncate text-[13px] text-fg/90 sm:block">{volOf(t)}</span>
      <span className="num hidden truncate text-[13px] text-fg/90 sm:block">{holdersOf(t)}</span>
      <span className="num hidden truncate text-[13px] text-fg/90 sm:block">{pct !== null ? `${pct}%` : "-"}</span>
      <span className="num hidden truncate text-right text-[12px] text-mut sm:block">{ageOf(t, now)}</span>
    </Link>
  );
}

export function ZkDiscover() {
  const cfg = zkChain();
  const { data, error } = usePoll<{ tokens: TokenSummary[]; error?: string }>(cfg ? zkApi.tokens() : null, { every: 15_000, persist: true });
  const { facts } = useZkPadFacts();
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<ZkSort>("new");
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

  const tokens = data?.tokens ?? null;
  const list = useMemo(() => (tokens ? zkSort(zkFilter(tokens, q), sort) : null), [tokens, q, sort]);
  const venue = cfg ? `${v2DexName(cfg)} v2` : "the pool";
  const failed = !tokens && !!error;

  return (
    <div className="space-y-6 md:space-y-10" data-zk-discover>
      <section className="relative overflow-hidden rounded-3xl border border-white/[0.08] bg-white/[0.022] px-5 py-7 sm:px-8 sm:py-9">
        <span aria-hidden className="pointer-events-none absolute -right-24 -top-28 h-72 w-72 rounded-full bg-acc/[0.12] blur-3xl" />
        <div className="relative max-w-2xl">
          <p className="text-[12px] font-semibold uppercase tracking-[0.14em] text-acc">{ZKPAD.chainLabel} launchpad {ZKPAD.lineage}</p>
          <h1 className="mt-3 font-display text-[28px] font-bold leading-[1.1] tracking-tight text-fg sm:text-[38px]">{ZKPAD.tagline}</h1>
          <p className="mt-3 text-[14px] leading-relaxed text-mut sm:text-[15px]">
            One transaction creates the token and opens its market on a bonding curve. When the curve fills, the market moves to {venue} and the liquidity is locked.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-2.5">
            <Link href="/zk/launch" prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]"><Rocket size={16} /> Launch a token</Link>
            <Link href="/zk/docs" prefetch={false} className="btn-ghost min-h-[44px] px-5 text-[14px]">How it works</Link>
          </div>
        </div>
        {/* The pad's own terms, read from the contract. No platform-wide totals here (launch counts, summed volume):
            the same rule STARKPad's hero follows (owner 2026-12-08). Each token's own figures are on its card. */}
        <div className={clsx("relative mt-7 grid grid-cols-2 lg:grid-cols-4", ZK_GRID_GAP)} data-zk-terms>
          <ZkFigure k="Launch fee" v={facts.creationFee === null ? "-" : facts.creationFee === 0n ? "None" : `${formatWei(facts.creationFee)} ETH`} title="Read from the pad contract" />
          <ZkFigure k="Trade fee on the curve" v={fmtBps(facts.tradeFeeBps)} title="Read from the pad contract" />
          <ZkFigure k="Curve graduates after" v={facts.gradTarget === null ? "-" : `${formatWei(facts.gradTarget)} ETH`} title="ETH raised on the standard curve before the market moves to a pool. Read from the pad contract" />
          <ZkFigure k="Liquidity lock" v={facts.minLockSec === null ? "-" : `${Math.floor(facts.minLockSec / 86400)} days`} title="How long a graduated market's liquidity is locked. Read from the pad contract" />
        </div>
      </section>

      <section className="space-y-4" aria-labelledby="zk-board">
        <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
          <h2 id="zk-board" className={clsx(ZK_TITLE, "mr-1")}>Tokens</h2>
          <label className="relative w-full min-w-0 sm:w-auto sm:max-w-sm sm:flex-1">
            <span className="sr-only">Search tokens</span>
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-mut" />
            <input className="input h-11 w-full !pl-9" type="search" inputMode="search" autoComplete="off" spellCheck={false} placeholder="Name, ticker or address" value={q} onChange={(e) => setQ(e.target.value.slice(0, 80))} />
          </label>
          <div className="-mx-1 flex min-w-0 max-w-full gap-1 overflow-x-auto px-1 text-[13px] font-semibold [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="group" aria-label="Order">
            {ZK_SORTS.map((s) => (
              <button key={s.k} type="button" aria-pressed={sort === s.k} onClick={() => setSort(s.k)}
                className={clsx("inline-flex min-h-[36px] shrink-0 items-center whitespace-nowrap rounded-lg px-3 py-1 transition-colors [@media(pointer:coarse)]:min-h-[44px]", sort === s.k ? "bg-white/[0.09] text-fg" : "text-mut hover:bg-white/[0.05] hover:text-fg")}>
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
        {list && q.trim() ? <p className="num text-[12px] leading-5 text-mut" role="status" data-zk-matches>{list.length} {list.length === 1 ? "match" : "matches"}</p> : null}

        {failed ? (
          <p role="alert" className="py-10 text-center text-sm text-mut">Could not read the launches from {ZKPAD.chainLabel}. Retrying.</p>
        ) : !list ? (
          view === "grid"
            ? <div className={clsx("grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4", ZK_GRID_GAP)}>{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[332px] rounded-2xl" />)}</div>
            : <div className="space-y-2">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-[64px] rounded-xl" />)}</div>
        ) : list.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/[0.1] px-6 py-12 text-center" data-zk-empty>
            {tokens && tokens.length === 0 ? (
              <>
                <p className="text-[16px] font-semibold text-fg">No token has launched on {ZKPAD.name} yet.</p>
                <p className="mx-auto mt-2 max-w-md text-[13px] leading-relaxed text-mut">The pad is live on {ZKPAD.chainLabel}. The first launch will appear here as soon as its transaction lands.</p>
                <Link href="/zk/launch" prefetch={false} className="btn-primary mt-5 min-h-[44px] px-5 text-[14px]"><Rocket size={16} /> Launch the first token</Link>
              </>
            ) : (
              <p className="text-sm text-mut">No token matches that search.</p>
            )}
          </div>
        ) : view === "grid" ? (
          <div className={clsx("grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4", ZK_GRID_GAP)} data-zk-cards>
            {list.slice(0, shown).map((t) => <Card key={t.address} t={t} now={now} venue={venue} />)}
          </div>
        ) : (
          <div className="space-y-2" data-zk-rows>
            <div className="hidden grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))_56px] gap-3 px-4 text-[11px] leading-4 text-mut sm:grid" aria-hidden>
              <span>Token</span><span>Market cap</span><span>Vol 24h</span><span>Holders</span><span>Curve</span><span className="text-right">Age</span>
            </div>
            {list.slice(0, shown).map((t) => <Row key={t.address} t={t} now={now} venue={venue} />)}
          </div>
        )}
        {list && list.length > shown && (
          <div className="text-center"><button type="button" onClick={() => setShown((n) => n + PAGE)} className="btn-ghost min-h-[40px] !px-5 !text-[13px] [@media(pointer:coarse)]:min-h-[44px]">Show more <span className="num text-mut">({list.length - shown})</span></button></div>
        )}
      </section>
    </div>
  );
}
