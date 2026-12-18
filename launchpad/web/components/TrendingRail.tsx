"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { Avatar, Skeleton } from "./ui";
import { CaretUp, CaretDown, Trending, Sparkles, Check } from "./icons";
import { useChain } from "./ChainProvider";
import { withBase } from "@/lib/basePath";
import { fmtCompact, fmtDuration } from "@/lib/format";
import { readUsd, type UsdReading } from "@/lib/usd";
import { UNREAD_LIQUIDITY, UNREAD_TRADES } from "@/lib/unread";
import type { PartKey, TrendingResult, TrendingToken } from "@/lib/server/trending";

// Featured + trending rails. Both scroll INSIDE their own container - the page itself
// never gains a horizontal scrollbar, which is the whole point on a 375px screen.
//
// EVERY DOLLAR FIGURE HERE GOES THROUGH `lib/usd.ts`, and until this round none of them did.
// This is the site's FRONT DOOR - the rail sits above the feed on `/` and on every chain
// page - and it was the loudest of the ten surfaces that printed `<figure> * <the quote
// asset's USD price>` with a `$` in front and no test on the second half. Measured on one
// fork, in one second, with CoinGecko refused, on ONE launch:
//
//     /board card                              4.47 WBNB
//     / TrendingRail   MCAP $2.7K  24H VOL $600.00  LIQUIDITY $1.2K
//     / TokenCard, same page, 150 lines lower   4.47 WBNB
//
// `$600.00` is 1 WBNB of volume times ./server/prices' anchor constant: the constant itself,
// to the cent, published as a dollar volume, three inches above the same launch printed
// honestly. `lib/server/trending.ts` now carries the base twins and the `unread` list that
// let this file state the case; see the block on `TrendingToken` for why it could not before.

const PART_CLS: Record<PartKey, string> = {
  vol24h: "bg-acc2",
  vol1h: "bg-acc",
  turnover: "bg-warn",
  mcap: "bg-white/50",
  liquidity: "bg-cyan",
  holders: "bg-white/30",
  growth: "bg-up/60",
  traders: "bg-up",
  txns: "bg-pink",
  recency: "bg-acc/50",
};

/* ── The five figures on a card, each one decided ONCE, by `lib/usd.ts` ────────────────
 *
 * `source` is the figure's OWN source, i.e. the read that can be absent independently of the
 * USD reference. Market cap and price have none worth naming: they come off the launch
 * record, and a row existing at all means that was read. Volume comes from the trade sweep
 * and liquidity from the pool's reserves, and `lib/server/trending.ts` names both when
 * `marketData` throws - which is why `enriched` no longer gates these figures itself. One
 * rule, one vocabulary, one place it can be wrong. */
const price = (t: TrendingToken): UsdReading =>
  readUsd({ data: t, usd: t.priceUsd, base: t.priceBase, quoteSymbol: t.quoteSymbol, rate: t.quoteUsd, kind: "price", emptyText: "-" });
const mcap = (t: TrendingToken): UsdReading =>
  readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol, rate: t.quoteUsd, emptyText: "-" });
const vol24h = (t: TrendingToken): UsdReading =>
  readUsd({ data: t, usd: t.volume24hUsd, base: t.volume24hBase, quoteSymbol: t.quoteSymbol, rate: t.quoteUsd, source: UNREAD_TRADES });
const liquidity = (t: TrendingToken): UsdReading =>
  readUsd({ data: t, usd: t.liquidityUsd, base: t.liquidityBase, quoteSymbol: t.quoteSymbol, rate: t.quoteUsd, source: UNREAD_LIQUIDITY });

/** The base twin of a money term, for the hover breakdown. The score is computed off the USD
 *  figures, but what the breakdown PRINTS is a magnitude, so it takes the same branch as the
 *  tiles above it - a tooltip reading "24h volume: $600.00" is the anchor constant published
 *  in a title attribute rather than on the face of the card. */
const PART_BASE: Partial<Record<PartKey, (t: TrendingToken) => number>> = {
  vol1h: (t) => t.vol1hBase,
  vol24h: (t) => t.volume24hBase,
  liquidity: (t) => t.liquidityBase,
  mcap: (t) => t.mcapBase,
};

function fmtPart(t: TrendingToken, key: PartKey, raw: number): string {
  if (key === "mcap" && t.sinceLaunch != null) return `${raw >= 10 ? Math.round(raw) : raw.toFixed(1)}× launch cap`;
  const baseOf = PART_BASE[key];
  if (baseOf) return readUsd({ data: t, usd: raw, base: baseOf(t), quoteSymbol: t.quoteSymbol, rate: t.quoteUsd }).text;
  if (key === "turnover") return `${raw >= 10 ? Math.round(raw) : raw.toFixed(1)}×`;
  if (key === "recency") return raw < 0 ? "never" : `${fmtDuration(raw)} ago`;
  return fmtCompact(raw);
}

/** The full ranking rationale as plain text - the rail shows a bar, this says why. */
function explain(t: TrendingToken): string {
  if (!t.enriched) return "No live market data: metrics unknown (not zero), so it ranks last.";
  const lines = [...t.parts]
    .sort((a, b) => b.points - a.points)
    .map((p) => `${p.label}: ${fmtPart(t, p.key, p.raw)} → ${p.points.toFixed(1)} of ${(p.weight * 100).toFixed(0)} pts`);
  const pen = t.penalties.map((p) => `${p.label} (x${p.factor.toFixed(2)}): ${p.note}`);
  return [t.why, t.score === null ? "Score unknown: too little read to rank" : `Score ${t.score.toFixed(1)} / 100`, ...lines, ...pen].filter(Boolean).join("\n");
}

/** Stacked contribution bar - each term's width is what it actually contributed. */
function ScoreBar({ t }: { t: TrendingToken }) {
  const total = t.parts.reduce((s, p) => s + p.points, 0);
  if (total <= 0) return <div className="h-1.5 w-full rounded-full bg-white/[0.06]" />;
  return (
    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
      {t.parts
        .filter((p) => p.points > 0)
        .map((p) => (
          <span key={p.key} className={clsx("h-full", PART_CLS[p.key])} style={{ width: `${(p.points / total) * 100}%` }} />
        ))}
    </div>
  );
}

function Change({ pct, enriched }: { pct: number; enriched: boolean }) {
  if (!enriched) return <span className="chip border-white/10 bg-white/[0.03] text-mut">no data</span>;
  const flat = Math.abs(pct) < 0.05;
  if (flat) return <span className="chip border-white/10 bg-white/[0.03] text-mut">flat</span>;
  const up = pct > 0;
  return (
    <span className={clsx("chip", up ? "border-up/30 bg-up/10 text-up" : "border-down/30 bg-down/10 text-down")}>
      {up ? <CaretUp size={11} /> : <CaretDown size={11} />} {Math.abs(pct).toFixed(1)}%
    </span>
  );
}

/** One tile. `r` carries the reason as well as the text, so a figure shown in quote units or
 *  withheld outright says why on hover rather than looking like a formatting quirk. */
function Metric({ label, r }: { label: string; r: UsdReading }) {
  return (
    <div className="min-w-0" title={r.title || undefined}>
      <div className="label text-[9px]">{label}</div>
      <div className={clsx("truncate font-mono text-xs font-semibold tabular-nums", r.state === "unread" || r.state === "no-unit" ? "text-mut" : undefined)}>
        {r.text}
      </div>
    </div>
  );
}

/** The headline price, same decision, bigger type. */
function Price({ r, className }: { r: UsdReading; className: string }) {
  return (
    <span className={clsx(className, r.state === "unread" || r.state === "no-unit" ? "text-mut" : undefined)} title={r.title || undefined}>
      {r.text}
    </span>
  );
}

/** EXPORTED so it can be rendered on its own. The rail itself is a hooks-driven client
 *  component (poll + chain context) that no proof can render, and a card nothing can render
 *  is a card nothing can check - which is how it printed the anchor constant as a dollar
 *  volume on the front page for a whole round. `contracts/script/prove-tax-row.mjs` renders
 *  these two off payloads in the real shape and reads the strings back out. */
export function TrendCard({ t }: { t: TrendingToken }) {
  const top = [...t.parts].sort((a, b) => b.points - a.points)[0];
  return (
    <Link
      href={`/token/${t.address}`}
      title={explain(t)}
      className="group w-[220px] shrink-0 snap-start sm:w-[236px]"
    >
      <div className="glass h-full p-3 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:border-acc/30 group-hover:shadow-glow">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] font-bold text-mut">#{t.rank}</span>
          <Avatar address={t.address} symbol={t.symbol} size={28} logo={t.logo} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              <span className="truncate font-mono text-xs font-bold">${t.symbol}</span>
              {t.kyc && <span className="text-up" title="Creator identity-verified"><Check size={10} /></span>}
            </div>
            <div className="truncate text-[10px] text-mut">{t.name}</div>
          </div>
        </div>

        <div className="mt-2.5 flex items-center justify-between gap-2">
          <Price r={price(t)} className="truncate font-mono text-sm font-bold tabular-nums" />
          <Change pct={t.priceChange24hPct} enriched={t.enriched} />
        </div>

        <div className="mt-2.5 grid grid-cols-2 gap-2">
          <Metric label="24h vol" r={vol24h(t)} />
          <Metric label="Liquidity" r={liquidity(t)} />
        </div>

        <div className="mt-2.5">
          <ScoreBar t={t} />
          <div className="mt-1.5 flex items-center justify-between text-[10px] text-mut">
            <span className="truncate">{t.enriched ? `led by ${top?.label.toLowerCase() ?? "activity"}` : "metrics unavailable"}</span>
            <span className="font-mono tabular-nums">{t.score === null ? "-" : t.score.toFixed(0)}</span>
          </div>
        </div>
      </div>
    </Link>
  );
}

export function FeaturedCard({ t, curated }: { t: TrendingToken; curated: boolean }) {
  return (
    <Link href={`/token/${t.address}`} title={explain(t)} className="group w-[268px] shrink-0 snap-start sm:w-[300px]">
      <div className="glass h-full border-acc/20 p-4 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:border-acc/40 group-hover:shadow-glow">
        <div className="flex items-start gap-3">
          <Avatar address={t.address} symbol={t.symbol} size={38} logo={t.logo} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-display text-sm font-bold">{t.name}</span>
              <span className="font-mono text-[11px] text-mut">${t.symbol}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <span className="chip border-acc/30 bg-acc/10 text-acc">
                <Sparkles size={10} /> {curated ? "Featured" : "Top ranked"}
              </span>
              {t.kyc && <span className="chip border-up/40 bg-up/10 text-up"><Check size={10} /> KYC</span>}
            </div>
          </div>
        </div>

        <div className="mt-3 flex items-center justify-between gap-2">
          <Price r={price(t)} className="truncate font-mono text-base font-bold tabular-nums" />
          <Change pct={t.priceChange24hPct} enriched={t.enriched} />
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2">
          <Metric label="Mcap" r={mcap(t)} />
          <Metric label="24h vol" r={vol24h(t)} />
          <Metric label="Liquidity" r={liquidity(t)} />
        </div>

        <div className="mt-3">
          <ScoreBar t={t} />
        </div>
      </div>
    </Link>
  );
}

function RailSkeleton({ wide }: { wide?: boolean }) {
  return (
    <div className="flex gap-3 overflow-hidden pb-1">
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className={clsx("glass shrink-0 p-3", wide ? "w-[268px] sm:w-[300px]" : "w-[220px] sm:w-[236px]")}>
          <div className="flex items-center gap-2">
            <Skeleton className="h-7 w-7 rounded-2xl" />
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-2.5 w-1/3" />
            </div>
          </div>
          <Skeleton className="mt-3 h-4 w-1/2" />
          <Skeleton className="mt-3 h-6 w-full" />
          <Skeleton className="mt-3 h-1.5 w-full" />
        </div>
      ))}
    </div>
  );
}

export function TrendingRail({ limit = 12 }: { limit?: number }) {
  const [res, setRes] = useState<TrendingResult | null>(null);
  const [err, setErr] = useState("");
  const { chain, cfg } = useChain();

  useEffect(() => {
    let on = true;
    const key = `ignite.trending.${chain}`;
    // Seed from the last good result for this chain so a return visit / chain switch shows
    // data immediately instead of a skeleton while the fresh fetch runs behind it.
    let seeded = false;
    try {
      const cached = sessionStorage.getItem(key);
      if (cached) { setRes(JSON.parse(cached) as TrendingResult); seeded = true; }
    } catch { /* ignore */ }
    if (!seeded) setRes(null);
    setErr(""); // a previous chain's error must not sit over this chain's skeleton
    const load = () =>
      fetch(withBase(`/api/trending?chain=${chain}`), { cache: "no-store" })
        .then((r) => r.json())
        .then((d) => {
          if (!on) return;
          if (d.error) setErr(String(d.error));
          else {
            setErr("");
            setRes(d as TrendingResult);
            try { sessionStorage.setItem(key, JSON.stringify(d)); } catch { /* quota */ }
          }
        })
        .catch((e) => on && setErr(String(e)));
    load();
    // The server caches for 60s, so polling faster only burns bandwidth.
    const t = setInterval(() => { if (!document.hidden) load(); }, 30_000);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [chain]);

  const trending = (res?.trending ?? []).slice(0, Math.max(1, limit));
  const featured = res?.featured ?? [];
  const curated = res?.featuredSource === "curated";

  return (
    <section className="w-full min-w-0 overflow-hidden">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-display text-lg font-extrabold">
          <Trending size={16} /> Trending on {cfg.label}
        </h2>
        {res && res.enriched > 0 && (
          <span className="text-[11px] text-mut">
            ranked on 1h + 24h volume, depth, trades, traders, change
          </span>
        )}
      </div>

      {/* Two-tier, like the main feed below: the full-width error only when there is nothing
          to fall back to. A failed 30s poll over seeded/last-good cards keeps the cards and
          shows a small warn line instead of replacing data-in-hand with a red box. */}
      {err && !res && <div className="glass border-danger/40 p-4 text-sm text-danger">Failed to load trending: {err}</div>}
      {err && res && <div className="glass mb-3 border-warn/40 p-2.5 text-xs text-warn">Showing the last good rail - refresh failed ({err}).</div>}

      {!res && !err && (
        <div className="space-y-4">
          <RailSkeleton wide />
          <RailSkeleton />
        </div>
      )}

      {res && trending.length === 0 && (
        <div className="glass p-8 text-center text-sm text-mut">
          {cfg.kind === "move" ? (
            <>Trending isn&apos;t tracked on {cfg.label} yet - trade the live curve from its token page.</>
          ) : (res.scanned ?? 0) === 0 ? (
            <>No tokens on {cfg.label} yet. <Link href="/create" className="text-acc">Launch the first →</Link></>
          ) : (
            <>None of the {res.scanned} token{res.scanned === 1 ? "" : "s"} on {cfg.label} {res.scanned === 1 ? "has" : "have"} traded yet.</>
          )}
        </div>
      )}

      {res && featured.length > 0 && (
        <div className="mb-4">
          <div className="label mb-2">{curated ? "Featured" : "Top ranked"}</div>
          <div className="flex snap-x gap-3 overflow-x-auto pb-2">
            {featured.map((t) => (
              <FeaturedCard key={t.address} t={t} curated={curated} />
            ))}
          </div>
        </div>
      )}

      {res && trending.length > 0 && (
        <div className="flex snap-x gap-3 overflow-x-auto pb-2">
          {trending.map((t) => (
            <TrendCard key={t.address} t={t} />
          ))}
        </div>
      )}
    </section>
  );
}

export default TrendingRail;
