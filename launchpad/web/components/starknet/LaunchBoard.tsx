"use client";
import { LookalikePill } from "./LookalikePill";
import { EcosystemPill } from "./EcosystemPill";
import { LockPill } from "./LockPill";
import { VetBadges } from "./VetBadges";
import { useEffect, useMemo, useState } from "react";
import { boardRows } from "@/lib/starknet/boardRows";
import { TokenSearch } from "./TokenSearch";
import Link from "next/link";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { prefetch } from "@/lib/client/poll";
import { fmtCompact, fmtUsdCompact, shortAddr, timeAgo } from "@/lib/format";
import { Skeleton } from "@/components/ui";
import { TokenAvatar } from "@/components/TokenAvatar";
import { splitSections, vetLookup } from "@/lib/starknet/vetting";

export interface BoardLaunch {
  token: string; name: string; symbol: string; creator: string; quoteSymbol: string; startMcapUsd: number; pooledPct: number; createdAt: number;
  live?: { priceUsd: number; mcapUsd: number; liquidityUsd: number; soldPct: number } | null;
  /** The lock check (live-contract audit H-1; absent on older answers = locked). */
  lpLock?: "locked" | "not-effective" | "unknown";
  /** 24h trading from the market reader's cache (null = not read yet: "-", never 0). */
  activity?: { lastTradeAt: number | null; trades24h: number; vol24Usd: number } | null;
  profile?: { image?: string; description?: string };
  kyc?: { verified: boolean };
  official?: boolean;
  /** Utility or meme (lib/starknet/vetting.ts launchKind: the recorded kind, else a tax over 2%). */
  kind?: "meme" | "utility"; taxBps?: number;
}
export interface ExternalToken {
  token: string; name: string; symbol: string; logo: string;  quoteSymbol: string;
  mcapUsd: number | null; volume24hUsd: number | null; change24hPct: number | null; holders: number | null; trades24h: number | null;
  createdAt: number; lastTradeAt: number | null; spark: [number, number][];
  /** the board cut this spark to its last point (lib/starknet/boardSlim.ts): the full one is fetched when shown */
  sparkCut?: boolean;
}
export interface BoardData { launches: BoardLaunch[]; /** STARKPad's vetted tokens (owner list); null/absent = unread */ vetted?: Record<string, { note: string }> | null; older?: { token: string; symbol: string; name: string; createdAt: number }[]; external?: ExternalToken[]; featured?: string[]; ownUnread?: boolean; ownSource?: "store" | "chain" | null; stats: { count: number | null; external?: number; strkUsd: number; liquidityUsd: number; locked?: { usd: number; read: number; of: number; at: number } | null; feeBps?: number; swapBps?: number; supplyBps?: number; v2?: boolean; platformBps?: number; owner?: string; onchainFee?: { minBps: number; maxBps: number; defaultBps: number } | null } }


/** Live board of Starknet launches: cap, 24h volume and trades, locked liquidity. */
/** Warms a token page before the click (its data and its chart), once per token per visit. */
const warmed = new Set<string>();
function warm(token: string) {
  if (warmed.has(token)) return;
  warmed.add(token);
  // Straight into the page's own polling store (same URLs), so the click shows data at once.
  prefetch(withBase(`/api/terminal/${token}?chain=starknet`), { persist: true });
  prefetch(withBase(`/api/starknet/chart?token=${token}&tf=15m`));
  void import("@/components/PriceChart").catch(() => {});
}

export { useBoard } from "./useBoard";

/** Everything tradeable on STARKPad: new launches made here and the rest of Starknet's trending tokens, featured first. */
type Sort = "hot" | "new" | "mcap";
const SORTS: { k: Sort; label: string }[] = [{ k: "hot", label: "Volume" }, { k: "new", label: "Newest" }, { k: "mcap", label: "Market cap" }];

export function LaunchBoard({ data, compact = false, limit, error = false, q: qExt }: { data: BoardData | null; compact?: boolean; limit?: number; error?: boolean; /** the page's one search: set = no search box of its own */ q?: string }) {
  const [src, setSrc] = useState<"all" | "starkpad" | "trending">("all");
  const [qOwn, setQ] = useState("");
  const q = qExt ?? qOwn;
  const [sort, setSort] = useState<Sort>("hot");
  // the search box finds any Starknet coin; the board's own rows lead its results
  const searchRows = useMemo(() => (data && limit === undefined && !compact ? boardRows(data.external ?? [], data.launches, data.featured ?? [], data.stats?.strkUsd ?? 0, undefined, data.older ?? []) : null), [data, limit, compact]);
  // the board didn't answer (and nothing is cached): say so instead of skeletons that never resolve
  if (!data && error) return <p role="alert" className="py-8 text-center text-sm text-mut">Couldn&apos;t load the launches. Retrying…</p>;
  if (compact) return <OurLaunches data={data} compact />;
  // Search and sort on the full board only (the home page shows a fixed preview).
  const full = limit === undefined;
  const term = full ? q.trim().toLowerCase().replace(/^\$/, "") : "";
  const hit = (t: { token: string; name: string; symbol: string }) => !term || t.symbol.toLowerCase().includes(term) || t.name.toLowerCase().includes(term) || (term.startsWith("0x") && term.length > 5 && t.token.toLowerCase().replace(/^0x0*/, "0x").includes(term.replace(/^0x0*/, "0x")));
  const ext = data?.external ?? [];
  const nLaunches = data?.stats?.count ?? data?.launches.length ?? 0;
  // Older launches (past the newest 30 the board reads live) are still found by search.
  const older = term && data?.older ? data.older.filter(hit).slice(0, 30) : [];
  const featured = term || sort !== "hot" ? [] : ext.filter((t) => data?.featured?.includes(t.token));
  const others = ext.filter((t) => !featured.includes(t) && hit(t));
  if (full && sort === "new") others.sort((a, b) => b.createdAt - a.createdAt);
  if (full && sort === "mcap") others.sort((a, b) => (b.mcapUsd ?? 0) - (a.mcapUsd ?? 0));
  const launches = data ? data.launches.filter(hit) : null;
  if (launches && full && sort === "mcap") launches.sort((a, b) => (b.live?.mcapUsd ?? b.startMcapUsd) - (a.live?.mcapUsd ?? a.startMcapUsd));
  const ours = data && launches ? { ...data, launches } : null;
  const nothing = !!term && !!launches && (src === "trending" || (!launches.length && !older.length)) && (src === "starkpad" || !others.length);
  return (
    <div className="space-y-4">
      {featured.length > 0 && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {featured.map((t) => <ExternalCard key={t.token} t={t} featured />)}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-1 gap-y-2 text-xs font-semibold">
        {(["all", "starkpad", "trending"] as const).map((k) => (
          <button key={k} type="button" aria-pressed={src === k} onClick={() => setSrc(k)} className={clsx("min-h-[34px] rounded-full px-3 py-1", src === k ? "bg-white/[0.1] text-fg" : "text-mut hover:text-fg")}>
            {k === "all" ? `All (${nLaunches + ext.length})` : k === "starkpad" ? `New on STARKPad (${nLaunches})` : `Trending (${ext.length})`}
          </button>
        ))}
        {full && (
          <span className="flex w-full gap-1.5 sm:ml-auto sm:w-auto">
            {qExt === undefined && <TokenSearch rows={searchRows} q={q} onQ={setQ} className="min-w-0 flex-1 sm:w-64" vetted={data?.vetted} />}
            <select aria-label="Sort tokens" value={sort} onChange={(e) => setSort(e.target.value as Sort)} className="rounded-lg border border-white/[0.08] bg-transparent px-2 py-1.5 text-xs font-semibold text-fg">
              {SORTS.map((x) => <option key={x.k} value={x.k} className="bg-[#0d0d48]">{x.label}</option>)}
            </select>
          </span>
        )}
      </div>
      {nothing ? <p className="py-8 text-center text-sm text-mut">No token matches &ldquo;{q.trim()}&rdquo;.</p> : (<>
        {src !== "trending" && (!term || !!launches?.length) && <OurLaunches data={ours} cap={limit} />}
        {src !== "trending" && older.length > 0 && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {older.map((t) => (
              <Link key={t.token} prefetch={false} href={`/terminal/${t.token}?chain=starknet`} className="flex items-center justify-between rounded-2xl border border-white/[0.07] bg-white/[0.015] px-3.5 py-2.5 text-sm hover:border-[#EC796B]/40">
                <span className="flex min-w-0 items-center gap-2"><TokenAvatar symbol={t.symbol} address={t.token} size={22} /><span className="min-w-0 truncate"><b>${t.symbol}</b> <LookalikePill r={t} /> <EcosystemPill token={t.token} /> <span className="text-mut">{t.name}</span></span></span>
                <span className="shrink-0 text-[11px] text-mut">{timeAgo(Math.floor(t.createdAt / 1000))}</span>
              </Link>
            ))}
          </div>
        )}
        {src !== "starkpad" && others.length > 0 && (
          <ExternalGrid list={others.slice(0, limit ?? (src === "trending" || term ? 200 : 60))} />
        )}
      </>)}
    </div>
  );
}

/** Full sparks for the shown cards the board cut: one request per new set of cut tokens, re-read once a copy is older
 *  than SPARK_TTL_MS (the board itself polls every 30 s). */
const SPARK_TTL_MS = 60_000;
const sparkStore = new Map<string, { at: number; v: [number, number][] }>();
const freshSpark = (token: string) => { const x = sparkStore.get(token); return x && Date.now() - x.at < SPARK_TTL_MS ? x.v : null; };
function ExternalGrid({ list }: { list: ExternalToken[] }) {
  const [, setGot] = useState(0);
  const missing = list.filter((t) => t.sparkCut && !freshSpark(t.token)).map((t) => t.token).slice(0, 60); // (60 per request keeps the URL ~4 KB; the next 60 follow)
  const ask = missing.join(",");
  useEffect(() => {
    if (!ask) return;
    let alive = true;
    fetch(withBase(`/api/starknet/launches?sparks=${ask}`)).then((r) => (r.ok ? r.json() : null)).then((j: { sparks?: Record<string, [number, number][]> } | null) => {
      if (!j?.sparks) return;
      for (const [k, v] of Object.entries(j.sparks)) if (Array.isArray(v)) { sparkStore.delete(k); sparkStore.set(k, { at: Date.now(), v }); }
      if (sparkStore.size > 2_000) sparkStore.delete(sparkStore.keys().next().value!);
      if (alive) setGot((n) => n + 1);
    }).catch(() => { /* a card without its line is fine */ });
    return () => { alive = false; };
  }, [ask]);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {list.map((t) => <ExternalCard key={t.token} t={t.sparkCut && sparkStore.has(t.token) ? { ...t, spark: sparkStore.get(t.token)!.v } : t} />)}
    </div>
  );
}

function Spark({ pts }: { pts: [number, number][] }) {
  if (pts.length < 2) return null;
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${(((p[0] - x0) / (x1 - x0 || 1)) * 100).toFixed(1)},${(28 - ((p[1] - y0) / (y1 - y0 || 1)) * 26).toFixed(1)}`).join("");
  const up = ys[ys.length - 1] >= ys[0];
  return (
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" className="mt-2 h-8 w-full" aria-hidden>
      <path d={d} fill="none" stroke={up ? "#7dd3a8" : "#EC796B"} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function ExternalCard({ t, featured = false }: { t: ExternalToken; featured?: boolean }) {
  const ch = t.change24hPct;
  return (
    <Link prefetch={false} href={`/terminal/${t.token}?chain=starknet`} onMouseEnter={() => warm(t.token)} onTouchStart={() => warm(t.token)}
      className={clsx("group block min-w-0 rounded-2xl border p-3.5 transition hover:bg-white/[0.03]", featured ? "border-[#EC796B]/50 bg-[#EC796B]/[0.06]" : "border-white/[0.07] bg-white/[0.015] hover:border-[#EC796B]/40")}>
      <div className="flex items-center gap-3">
        <TokenAvatar src={t.logo} symbol={t.symbol} address={t.token} size={40} square />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 truncate text-sm font-bold">${t.symbol}{featured && <span className="rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a0b08]">Featured</span>}{!featured && <LookalikePill r={{ token: t.token, symbol: t.symbol, name: t.name }} />}<EcosystemPill token={t.token} /></span>
          <span className="block truncate text-[11px] text-mut">{t.name} · {t.quoteSymbol} pair</span>
        </span>
        <span className="shrink-0 text-right">
          <span className="num block text-sm font-bold">{t.mcapUsd ? fmtUsdCompact(t.mcapUsd) : "-"}</span>
          {ch !== null && <span className={clsx("num block text-[11px]", ch >= 0.05 ? "text-up" : ch <= -0.05 ? "text-down" : "text-mut")}>{ch >= 0.05 ? "+" : ""}{Math.abs(ch) < 0.05 ? "0.0" : ch.toFixed(1)}%</span>}
        </span>
      </div>
      <Spark pts={t.spark} />
      <div className="mt-1 flex justify-between text-[10.5px] text-mut">
        <span className="num">vol {t.volume24hUsd == null ? "-" : fmtUsdCompact(t.volume24hUsd)}{t.trades24h ? ` · ${t.trades24h} trades` : ""}</span>
        <span className="num">{t.holders ? `${fmtCompact(t.holders)} holder${t.holders === 1 ? "" : "s"}` : t.lastTradeAt ? timeAgo(t.lastTradeAt) : ""}</span>
      </div>
    </Link>
  );
}

function OurLaunches({ data, compact = false, cap }: { data: BoardData | null; compact?: boolean; cap?: number }) {
  const rows = data?.launches ?? null;
  if (rows === null)
    return <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">{Array.from({ length: compact ? 3 : 6 }, (_, i) => <Skeleton key={i} className="h-32 rounded-2xl" />)}</div>;
  // our own list didn't answer: said plainly (never "no launches"); the other launchpads' tokens still show below
  if (data?.ownUnread) return <p role="status" className="py-6 text-center text-sm text-mut">STARKPad&apos;s own launch list couldn&apos;t be read right now. Retrying; the tokens below trade as usual.</p>;
  if (!rows.length) return <p className="py-8 text-center text-sm text-mut">No launches yet. Be the first.</p>;
  // read from the chain while STARKPad's own store doesn't answer: said so (logos and profiles come back with it)
  const chainNote = data?.ownSource === "chain" ? <p role="status" className="mb-2 text-[11px] text-mut">Read straight from Starknet just now: STARKPad&apos;s own store isn&apos;t answering, so this list may be incomplete and logos and profiles are missing until it does.</p> : null;
  if (chainNote) return <div>{chainNote}<OurLaunches data={{ ...data!, ownSource: null }} compact={compact} cap={cap} /></div>;
  // Two sections from the one polled list (owner 2026-12-07): Utility (vetted first, by 24h activity; then unvetted,
  // labeled) above Memes (the board's order). lib/starknet/vetting.ts splitSections.
  if (!compact) {
    const sec = splitSections(rows, data?.vetted);
    const utility = [...sec.vetted, ...sec.unvetted].slice(0, cap ?? 30);
    const memes = sec.memes.slice(0, cap ?? 30);
    const isVetted = vetLookup(data?.vetted);
    return (
      <div className="space-y-5">
        {[{ k: "utility", title: "Utility", list: utility }, { k: "memes", title: "Memes", list: memes }].filter((x) => x.list.length > 0).map((x) => (
          <section key={x.k} data-board-section={x.k}>
            <h3 className="mb-2 font-display text-sm font-semibold">{x.title} <span className="num font-normal text-mut">({x.list.length})</span></h3>
            <LaunchCards rows={x.list} vetOf={x.k === "utility" ? isVetted : null} isVet={isVetted} />
          </section>
        ))}
      </div>
    );
  }
  return <LaunchCards rows={rows.slice(0, 5)} compact vetOf={null} isVet={vetLookup(data?.vetted)} />;
}

/** The launch cards; `vetOf` (Utility only) marks each "Vetted" (with the owner's note as its title) or "Unvetted". */
function LaunchCards({ rows, compact = false, vetOf, isVet }: { rows: BoardLaunch[]; compact?: boolean; vetOf: ((token: string) => { note?: string } | null) | null; /** the team-vetted badges (any section) */ isVet: (token: string) => { note?: string } | null }) {
  return (
    <div className={compact ? "space-y-2" : "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"}>
      {rows.map((l) => {
        const vet = vetOf ? vetOf(l.token) : undefined;
        const teamVet = isVet(l.token);
        const mcap = l.live?.mcapUsd ?? l.startMcapUsd;
        const sold = l.live?.soldPct ?? 0;
        // Under a cent is an unread or broken USD price, not a market cap: "-" (house rule).
        const priced = mcap >= 0.01;
        // Nothing sold: the cap only moved with the pair's USD price (STRK), so no "1.25×" gain is shown.
        const noBuys = !!l.live && sold < 0.05;
        const up = l.live && priced && !noBuys ? mcap / l.startMcapUsd : 1;
        return (
          <Link key={l.token} prefetch={false} href={`/terminal/${l.token}?chain=starknet`} onMouseEnter={() => warm(l.token)} onTouchStart={() => warm(l.token)}
            className="group block min-w-0 rounded-2xl border border-white/[0.07] bg-white/[0.015] p-3.5 transition hover:border-[#EC796B]/40 hover:bg-white/[0.03]">
            <div className="flex items-center gap-3">
              <TokenAvatar src={l.profile?.image} symbol={l.symbol} address={l.token} size={40} square />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 truncate text-sm font-bold">${l.symbol}
                  <LookalikePill r={{ token: l.token, symbol: l.symbol, name: l.name, official: l.official }} />
                  {l.official && <span className="rounded-full bg-[#EC796B] px-1.5 py-px text-[9px] font-bold uppercase text-[#1a0b08]">Official</span>}
                  <LockPill lock={l.lpLock} />
                  {l.kyc?.verified && <span className="rounded-full bg-[#3ee08f]/20 px-1.5 py-px text-[9px] font-bold uppercase text-[#3ee08f]">KYC</span>}
                  <VetBadges vetted={!!teamVet} note={teamVet?.note} r={{ token: l.token, symbol: l.symbol, name: l.name, official: l.official }} lpLock={l.lpLock} />
                  {vet === null && <span data-unvetted title="Utility token not reviewed by STARKPad yet" className="rounded-full bg-white/[0.06] px-1.5 py-px text-[9px] font-bold uppercase text-mut">Unvetted</span>}
                </span>
                <span className="block truncate text-[11px] text-mut">{l.profile?.description || l.name} · {timeAgo(Math.floor(l.createdAt / 1000))}</span>
              </span>
              <span className="shrink-0 text-right">
                {/* A live read with a 0 market cap is a USD price that did not answer, not a $0 token. */}
                <span className="num block text-sm font-bold" title={l.live && !priced ? "USD price unavailable for this launch's pair right now" : undefined}>{l.live && !priced ? "-" : fmtUsdCompact(mcap)}</span>
                {/* vs the launch's starting cap (both ways; "cap" while it sits at the start) */}
                <span className={clsx("num block text-[11px]", up >= 1.005 ? "text-up" : up <= 0.995 ? "text-down" : "text-mut")} title={!l.live ? "Launch cap (live numbers unread)" : !priced ? "USD price unavailable right now" : noBuys ? "Nothing sold yet: the cap moves only with the pair's USD price" : "Market cap now vs at launch"}>{!l.live ? "at launch" : !priced ? "-" : Math.abs(up - 1) >= 0.005 ? `${up.toFixed(up < 10 ? 2 : 0)}×` : "cap"}</span>
              </span>
            </div>
            {!compact && (
              <>
                <div className="mt-3 flex justify-between border-t border-white/[0.06] pt-2 text-[10.5px] text-mut">
                  {/* direct launches (no curve, owner 2026-12-07): 24h volume and trades instead of "% sold" */}
                  <span className="num" data-launch-activity>{l.activity ? `${fmtUsdCompact(l.activity.vol24Usd)} 24h vol · ${l.activity.trades24h} ${l.activity.trades24h === 1 ? "trade" : "trades"}` : "- 24h vol"}</span>
                  {/* the quote side buyers paid in (a fresh pool holds only tokens: "LP locked", not "$0") */}
                  <span className="num">{l.lpLock === "not-effective" ? "Not effectively locked" : l.lpLock === "unknown" ? "LP lock -" : l.live ? (l.live.liquidityUsd >= 0.5 ? `${fmtUsdCompact(l.live.liquidityUsd)} locked` : "LP locked forever") : `by ${shortAddr(l.creator)}`}</span>
                </div>
              </>
            )}
          </Link>
        );
      })}
    </div>
  );
}
