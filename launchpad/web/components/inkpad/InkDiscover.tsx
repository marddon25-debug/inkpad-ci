"use client";
// INK Launcher's board: every launch on the Ink pad. One read feeds the whole page: the app's own token feed for Ink
// (/api/tokens?chain=ink-mainnet), which reads the pad's launches and landed trades from the chain, and /api/ink-board
// for the 24 h figures. A figure that was not read prints as "-". List or grid, as the reader last left it.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { inkCoinName } from "@/lib/inkpad/coins";
import { Skeleton } from "@/components/ui";
import { ArrowRight, Search } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import { fmtBps, shortAddr } from "@/lib/format";
import { ageShort } from "@/lib/tokenStats";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import { INK_SORTS, inkCreated, inkFilter, inkProgressPct, inkSort, type InkSort } from "@/lib/inkpad/board";
import { inkIsSecret } from "@/lib/inkpad/secrets";
import { InkChange, InkChip, InkProgress } from "./inkBits";
import { InkLine, InkSpin, capOf, changeOf, holdersOf, useInkTokens, volOf } from "./InkToken";

type View = "grid" | "list";
const PAGE = 24;
const VIEW_KEY = "ink.board.view";
const vars = (v: Record<`--${string}`, string | number>) => v as React.CSSProperties;
const ageOf = (t: TokenSummary, now: number) => ageShort(inkCreated(t), now) || "-";

function Flags({ t }: { t: TokenSummary }) {
  const onCurve = t.mode === "CURVE" && !t.graduated;
  return (
    <>
      {onCurve && <InkChip tone="acc" title="Trading on the pad's bonding curve">Curve</InkChip>}
      {t.currentTaxBps > 0 && <InkChip tone={t.currentTaxBps > t.taxBps ? "warn" : "mut"} title="The token's own tax on a trade right now, read from the token">Tax {fmtBps(t.currentTaxBps)}</InkChip>}
    </>
  );
}
// (on a phone's list line an ETH pair goes without saying: the ticker, the volume and the tax need the room; any other coin is named)
const Pair = ({ t, line }: { t: TokenSummary; line?: boolean }) => <span className="truncate"><bdi dir="ltr">${t.symbol || "-"}</bdi>{t.quoteSymbol ? <span className={clsx("opacity-90", line && inkCoinName(t.quoteSymbol) === "ETH" && "max-sm:hidden")}> / {inkCoinName(t.quoteSymbol)}</span> : null}</span>;

/** The row for somebody who hears the page: its name and its figures. */
const aloud = (t: TokenSummary) => { const c = changeOf(t); return `${t.name || "-"} ($${t.symbol || "-"}), market cap ${capOf(t).text}, ${c === null ? "" : `24 hours ${c > 0 ? "+" : ""}${c.toFixed(1)}%, `}volume ${volOf(t)}, holders ${holdersOf(t)}`; };

function Card({ t, i, now }: { t: TokenSummary; i: number; now: number }) {
  const cap = capOf(t);
  const pct = inkProgressPct(t);
  const href = inkTokenHref(t.address);
  if (!href) return null;
  return (
    <Link href={href} prefetch={false} aria-label={aloud(t)} className="lq-card lq-token" data-wet="7" data-ink-card>
      <span className="flex min-w-0 items-center gap-3.5">
        <InkSpin address={t.address} symbol={t.symbol} logo={t.logo} size={54} i={i} spin={false} />
        <span className="min-w-0 flex-1">
          <b className="lq-h3 block truncate pb-0.5 !text-[20px]">{t.name || "-"}</b>
          <span className="lq-soft flex min-w-0 items-center gap-1.5 text-[13px]"><Pair t={t} /><Flags t={t} /></span>
        </span>
      </span>
      <InkLine pts={t.spark} i={i % 8} id={`c${i}`} className="lq-token-spark" />
      {pct !== null ? <span className="mb-3 block"><InkProgress pct={pct} label={`${pct}%`} symbol={t.symbol} /></span> : null}
      <span className="flex items-end justify-between gap-2">
        <b key={cap.text} title={cap.title || "Market cap"} className="lq-num lq-roll truncate text-[29px] leading-none">{cap.text}</b>
        <InkChange pct={changeOf(t)} title="24 hours" className="lq-change" dash />
      </span>
      <span className="lq-pair"><span>Vol 24h <b className="num">{volOf(t)}</b></span><span>Holders <b className="num">{holdersOf(t)}</b></span></span>
      <span className="lq-soft num mt-2 flex items-center justify-between gap-2 text-[12px]"><span className="truncate">{shortAddr(t.address)}</span><span className="shrink-0">{ageOf(t, now)}</span></span>
    </Link>
  );
}

function Row({ t, i, now }: { t: TokenSummary; i: number; now: number }) {
  const cap = capOf(t);
  const href = inkTokenHref(t.address);
  if (!href) return null;
  return (
    <Link href={href} prefetch={false} aria-label={aloud(t)} className="lq-line-row" data-fill data-ink-row>
      <span className="flex min-w-0 items-center gap-3.5">
        <InkSpin address={t.address} symbol={t.symbol} logo={t.logo} size={44} i={i} spin={false} />
        <span className="min-w-0">
          <b className="block truncate text-[16px] font-bold leading-tight text-fg">{t.name || "-"}</b>
          <span className="lq-soft mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px]"><Pair t={t} line /><span className="num shrink-0 sm:hidden">Vol {volOf(t)}</span><Flags t={t} /></span>
        </span>
      </span>
      <InkLine pts={t.spark} i={i % 8} id={`r${i}`} className="lq-row-spark" />
      <span className="min-w-0 text-right">
        <b key={cap.text} className="lq-num lq-roll block truncate text-[19px] leading-tight" title={cap.title || "Market cap"}>{cap.text}</b>
        <span className="mt-1 block sm:hidden"><InkChange pct={changeOf(t)} title="24 hours" className="text-[12.5px]" dash /></span>
      </span>
      <span className="lq-wide"><InkChange pct={changeOf(t)} title="24 hours" className="lq-change" dash /></span>
      <span className="lq-wide num" data-ink-vol>{volOf(t)}</span>
      <span className="lq-wide num">{holdersOf(t)}</span>
      <span className="lq-wide lq-soft num">{ageOf(t, now)}</span>
    </Link>
  );
}

/** The full board, under Trending on the home (InkHome.tsx passes its title): search, order, list or grid. Before the
 *  first launch, and when the feed did not answer, it says so. */
export function InkDiscover({ title }: { title?: React.ReactNode }) {
  const { tokens, error } = useInkTokens();
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<InkSort>("new");
  const [view, setView] = useState<View>("list");
  const [shown, setShown] = useState(PAGE);
  // "now" for ages: set after mount (the server and the first client render agree), then once a minute
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000));
    try { if (localStorage.getItem(VIEW_KEY) === "grid") setView("grid"); } catch { /* a browser that keeps nothing */ }
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 60_000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => { setShown(PAGE); }, [q, sort, view]);
  const look = (v: View) => { setView(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* as above */ } };

  const list = useMemo(() => (tokens ? inkSort(inkFilter(tokens, q), sort) : null), [tokens, q, sort]);
  const failed = !tokens && !!error;
  const none = !!tokens && tokens.length === 0;

  return (
    <div data-ink-board>
      <div className="lq-head">
        {title ?? <h2 className="sr-only">Tokens</h2>}
        {!none && !failed ? (
          <div className="lq-pick lq-pick-sort" style={vars({ "--n": INK_SORTS.length, "--at": INK_SORTS.findIndex((s) => s.k === sort) })} role="group" aria-label="Order">
            {INK_SORTS.map((s) => <button key={s.k} type="button" aria-pressed={sort === s.k} onClick={() => setSort(s.k)}>{s.label}</button>)}
          </div>
        ) : null}
      </div>

      {none || failed ? (
        <div className="lq-card lq-none" data-ink-empty>
          {failed ? (
            <p role="alert" className="lq-soft text-[15px]">Could not read the launches from {INKPAD.chainLabel}. Retrying.</p>
          ) : (
            <>
              <p className="lq-h3">No token has launched on {INKPAD.name} yet.</p>
              <Link href="/ink/launch" prefetch={false} className="lq-btn lq-btn-ink">Launch the first token <ArrowRight size={18} /></Link>
            </>
          )}
        </div>
      ) : (
        <div className={clsx("lq-board", view === "list" && "lq-card")}>
          <div className="lq-board-bar">
            <label className="relative block min-w-0 flex-1">
              <span className="sr-only">Search tokens</span>
              <Search size={18} className="lq-soft pointer-events-none absolute left-[18px] top-1/2 z-[1] -translate-y-1/2" />
              <input className="input ink-search h-[52px] w-full !pl-[46px] text-[15px]" type="search" inputMode="search" autoComplete="off" spellCheck={false} placeholder="Token or address" value={q} onChange={(e) => setQ(e.target.value.slice(0, 80))} />
            </label>
            <div className="lq-pick lq-pick-view" style={vars({ "--n": 2, "--at": view === "list" ? 0 : 1 })} role="group" aria-label="View">
              <button type="button" aria-pressed={view === "list"} onClick={() => look("list")}>List</button>
              <button type="button" aria-pressed={view === "grid"} onClick={() => look("grid")}>Grid</button>
            </div>
          </div>

          {tokens && error ? <p role="status" className="lq-soft px-4 pb-2 text-[12.5px]">The list could not be refreshed just now. Showing the last read.</p> : null}
          {/* a count only for a search (how many matched), never a platform total */}
          {list && q.trim() ? <p className="lq-soft num px-4 pb-2 text-[13px]" role="status" data-ink-matches>{list.length} {list.length === 1 ? "match" : "matches"}</p> : null}

          {!list ? (
            <div className={view === "grid" ? "lq-tokens" : "space-y-2 px-3 pb-3"}>{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className={view === "grid" ? "h-[300px] !rounded-[36px]" : "h-[66px] !rounded-[34px]"} />)}</div>
          ) : list.length === 0 ? (
            // (this list holds what was launched here; the terminal has every token on Ink and opens any address)
            <div className="grid justify-items-center gap-4 px-4 py-10 text-center" data-ink-elsewhere>
              <p className="lq-soft text-[15px]">No token launched here matches.</p>
              {inkIsSecret(q) ? null : <Link href={`${INKPAD.home}/terminal?${/^0x[0-9a-f]{40}$/i.test(q.trim()) ? "t" : "q"}=${encodeURIComponent(q.trim().toLowerCase())}`} prefetch={false} className="lq-btn lq-btn-glass">Look on all of {INKPAD.chainLabel} <ArrowRight size={17} aria-hidden /></Link>}
            </div>
          ) : view === "grid" ? (
            <div className="lq-tokens" data-ink-cards>{list.slice(0, shown).map((t, i) => <Card key={t.address} t={t} i={i} now={now} />)}</div>
          ) : (
            <div data-ink-rows>
              <div className="lq-line-head" aria-hidden><span>Token</span><span /><span className="text-right">Market cap</span><span>24h</span><span>Vol 24h</span><span>Holders</span><span>Age</span></div>
              {list.slice(0, shown).map((t, i) => <Row key={t.address} t={t} i={i} now={now} />)}
            </div>
          )}
          {list && list.length > shown && (
            <div className="py-5 text-center"><button type="button" onClick={() => setShown((n) => n + PAGE)} className="lq-btn lq-btn-glass !min-h-[46px] !text-[14.5px]" data-fill>Show more <span className="num opacity-70">({list.length - shown})</span></button></div>
          )}
        </div>
      )}
    </div>
  );
}
