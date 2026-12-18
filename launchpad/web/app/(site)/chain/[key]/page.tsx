"use client";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useParams, useRouter, notFound } from "next/navigation";
import Link from "next/link";
import { m } from "framer-motion";
import clsx from "clsx";
import { TokenCard, TokenCardSkeleton, type TokenSummary } from "@/components/TokenCard";
import { useDiscover } from "@/components/DiscoverFeed";
import type { DiscoverToken } from "@/app/api/discover/route";

/** A chain-feed token with the Discover feed's market stats for it (absent feed = still loading). */
function withMarket(t: TokenSummary, d: DiscoverToken | undefined, feedLoaded: boolean): TokenSummary {
  if (!feedLoaded) return t;
  return { ...t, stats: d?.stats ?? null, hot: d?.hot ?? null, kyc: t.kyc || !!d?.kyc, createdAt: t.createdAt || d?.createdAt || 0 };
}
import { ChainLogo } from "@/components/ChainLogo";
import { AddElysiumButton } from "@/components/elysium/AddElysiumButton";
import dynamic from "next/dynamic";
import { crossSiteUrl, isElyspadHost } from "@/lib/site";
// Only the Elysium chain page renders these: their ~190 KB gz stays out of every other chain page's first load
// (measured 2026-11-11). Server rendering kept, so the Elysium page's first HTML is unchanged.
const ElysiumMarket = dynamic(() => import("@/components/elysium/ElysiumMarket").then((mod) => mod.ElysiumMarket));
const ElyspadFeatured = dynamic(() => import("@/components/elysium/ElysiumMarket").then((mod) => mod.ElyspadFeatured));
// client only: it reads the wallet's saved state (localStorage)
const MirrorHoldings = dynamic(() => import("@/components/mirror/MirrorHoldings").then((m) => m.MirrorHoldings), { ssr: false });
const noSub = () => () => {};
import { useChain } from "@/components/ChainProvider";
import { CHAINS, isDeployed, v2DexLabel, v3DexLabel } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { Appear } from "@/lib/client/appear";
import { fmtUsdCompact, shortAddr } from "@/lib/format";
import { readTotalUsd } from "@/lib/usd";
import { SECTORS, type SectorId } from "@/lib/sectors";
import { Rocket, Bolt, ArrowLeft, ExternalLink, Copy, Check } from "@/components/icons";

// A launchpad page PER BLOCKCHAIN. Each chain runs its own contracts, so this page is the
// home of that network's launchpad: its own feed, stats, deployed addresses and CTAs.
// Opening it also switches the app's active chain, so Create/Trade/Bridge follow along.

type Sort = "new" | "mcap" | "progress";
type Filter = "all" | "V3LP" | "V2PAIR" | "CURVE" | "graduated";
const FILTERS: Filter[] = ["all", "V3LP", "V2PAIR", "CURVE", "graduated"];
const MOVE_FILTERS: Filter[] = ["all", "CURVE", "graduated"];
const SORTS: Sort[] = ["new", "mcap", "progress"];

export default function ChainLaunchpad() {
  const { key } = useParams<{ key: string }>();
  const cfg = CHAINS.find((c) => c.key === key);
  const { chain, setChain } = useChain();
  const router = useRouter();
  const syncedRouteKey = useRef<string | null>(null);
  const adopting = useRef(false);
  const elyspad = useSyncExternalStore(noSub, () => isElyspadHost(window.location.hostname), () => false);
  const [sort, setSort] = useState<Sort>("new");
  const [filter, setFilter] = useState<Filter>("all");
  const [cat, setCat] = useState<"all" | SectorId>("all");
  const [copied, setCopied] = useState("");

  // Keep URL and picker in sync without letting the picker's stale value win on first render.
  // The former pair of effects raced: a direct /chain/bsc-mainnet visit could set BSC and then
  // immediately redirect back to whichever chain had been selected on the previous page.
  useEffect(() => {
    if (!cfg) return;
    // Elysium's page lives on elysium.unipad.club (its theme and logo); Arc's on unipad.club (lib/site.ts crossSiteUrl)
    const away = crossSiteUrl(key, window.location.hostname, window.location.pathname, window.location.search);
    if (away) { window.location.replace(away); return; }
    if (syncedRouteKey.current !== key) {
      syncedRouteKey.current = key;
      adopting.current = true;
      setChain(key);
      return;
    }
    // Until the context reports this route's chain, `chain` is the one from before: re-running this effect then (React
    // StrictMode runs every effect twice in dev) bounced /chain/elysium-mainnet straight back to the old chain.
    if (adopting.current) { if (chain === key) adopting.current = false; return; }
    // Once this route has been adopted, a later picker change should navigate the page too.
    if (chain && chain !== key && CHAINS.some((c) => c.key === chain)) router.replace(`/chain/${chain}`);
  }, [cfg, chain, key, router, setChain]);

  // Same URL Discover uses, so switching between the two costs no extra request.
  const feed = usePoll<{ tokens: TokenSummary[] }>(cfg ? withBase(`/api/tokens?chain=${cfg.key}&listed=1`) : null, { every: 15_000, persist: true }); // = Discover's period (and the CDN window)
  // Card market stats (liquidity, volume, age, buys/sells, dev, Hot, KYC) ride the shared Discover
  // poll (one cached request for every surface), matched to this chain's tokens by address.
  const disc = useDiscover(!!cfg);
  const discTokens = disc.data?.tokens;
  const marketBy = useMemo(() => {
    const m = new Map<string, DiscoverToken>();
    for (const x of discTokens ?? []) if (x.chain === cfg?.key) m.set(x.address.toLowerCase(), x);
    return m;
  }, [discTokens, cfg?.key]);
  const tokens = feed.data?.tokens ?? null;
  const err = feed.error;

  const stats = useMemo(() => {
    const list = tokens ?? [];
    return {
      count: list.length,
      // The same sum as `/`'s hero and the same rule - see `heroMcap` below. This page and
      // that one printed the identical `$69.4K` off the identical anchored rows while
      // `/board` and `/chains` printed `115.601 WBNB`; one launchpad, two answers, and the
      // dollar one was on both of the pages a visitor lands on first.
      mcap: heroMcap(tokens),
      graduated: list.filter((t) => t.graduated).length,
      onCurve: list.filter((t) => t.mode === "CURVE" && !t.graduated).length,
    };
  }, [tokens]);

  // Elysium: the hero counts every indexed Elysium token (all launchpads) from ElysPad's indexer, not only our pad's
  // launches (owner 2026-11-05: "3 TOKENS · $9.9K" under a ~$20K ELYSPAD card read as a contradiction).
  const [elysAll, setElysAll] = useState<{ total: number; volume24hUsd: number; launchpads: number } | null>(null);
  useEffect(() => {
    if (cfg?.key !== "elysium-mainnet") { setElysAll(null); return; }
    let dead = false;
    fetch(withBase("/api/elysium/market/tokens?limit=1"), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null))
      .then((d: { counts?: Record<string, number>; volume24hUsd?: number } | null) => {
        if (dead || !d?.counts) return;
        setElysAll({ total: d.counts.all ?? 0, volume24hUsd: d.volume24hUsd ?? 0, launchpads: Object.keys(d.counts).filter((k) => k !== "all" && k !== "other" && (d.counts![k] ?? 0) > 0).length });
      }).catch(() => {});
    return () => { dead = true; };
  }, [cfg?.key]);

  const isMove = cfg?.kind === "move";
  // Sui/Aptos markets are curves that graduate into a locked pool: no V3/V2 venue, no presales.
  // A filter picked on an EVM chain's page falls back to "all" here instead of hiding every card.
  const filters: Filter[] = isMove ? MOVE_FILTERS : FILTERS;
  const activeFilter: Filter = filters.includes(filter) ? filter : "all";
  const shown = useMemo(() => {
    if (!tokens) return [];
    const list = tokens.filter((t) => {
      if (cat !== "all" && t.sector !== cat) return false;
      if (activeFilter === "graduated") return t.graduated;
      if (activeFilter === "V3LP") return t.mode === "V3LP";
      if (activeFilter === "V2PAIR") return t.mode === "V2PAIR";
      if (activeFilter === "CURVE") return t.mode === "CURVE" && !t.graduated;
      return true;
    });
    return [...list].sort((a, b) => {
      // Test-network markets carry no USD figure; every one of them is priced in the same coin.
      if (sort === "mcap") return isMove ? b.mcapBase - a.mcapBase : (b.mcapUsd || 0) - (a.mcapUsd || 0);
      if (sort === "progress") return b.progressBps - a.progressBps;
      return b.createdAt - a.createdAt;
    });
  }, [tokens, sort, activeFilter, cat, isMove]);

  if (!cfg) return notFound();
  const deploymentLive = isDeployed(cfg);
  const mv = cfg.move;

  const copy = (label: string, value: string) => {
    navigator.clipboard?.writeText(value).then(() => {
      setCopied(label);
      setTimeout(() => setCopied(""), 1200);
    }).catch(() => {});
  };
  const addrUrl = (a: string) =>
    mv
      ? mv.vm === "sui" ? `${mv.explorer}/object/${a}` : `${mv.explorer}/account/${a}${mv.explorerSuffix ?? ""}`
      : cfg.explorer ? `${cfg.explorer}/address/${a}` : undefined;
  const contracts: (readonly [string, string])[] = mv
    ? mv.vm === "sui"
      ? [["Launchpad package", mv.packageId ?? ""], ["Launchpad object", mv.launchpadObject ?? ""]]
      : [["Launchpad module", mv.moduleAddress ?? ""], ["Market registry", mv.registryAddress ?? ""]]
    : [
        [`${v3DexLabel(cfg)} launchpad`, cfg.contracts.launchpad],
        ["UniPad V3 trade router", cfg.contracts.router],
        ["V2 launcher", cfg.contracts.v2Launcher || ""],
        [`${v2DexLabel(cfg)} external router`, cfg.contracts.v2Router || ""],
        [`${v2DexLabel(cfg)} external factory`, cfg.contracts.v2Factory || ""],
        ["UniPad V2 dividend router", cfg.contracts.v2DividendRouter || ""],
        ["Curve graduator", cfg.contracts.curveGraduator || ""],
        ["V4 launcher", cfg.contracts.v4Launcher || ""],
        ["LP locker", cfg.contracts.locker],
        ["Presale vault", cfg.contracts.presaleVault || ""],
      ];

  return (
    <div>
      <Link href="/chains" className="mb-3 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc">
        <ArrowLeft size={14} /> All networks
      </Link>

      {/* $ELYSPAD pinned first on Elysium, as $UNIPAD is on UniPad */}
      {cfg.key === "elysium-mainnet" && <ElyspadFeatured />}

      {/* chain-branded hero */}
      <section className="glass relative mb-4 overflow-hidden p-5 md:p-7">
        <div className="pointer-events-none absolute -right-20 -top-20 h-64 w-64 rounded-full blur-3xl" style={{ backgroundColor: `${cfg.color}26` }} />
        <div className="pointer-events-none absolute -bottom-24 -left-16 h-56 w-56 rounded-full blur-3xl" style={{ backgroundColor: `${cfg.accent2}1a` }} />
        <div className="relative flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
          <div className="max-w-xl">
            <div className="mb-3 flex items-center gap-2.5">
              <ChainLogo chainKey={cfg.key} color={cfg.color} size={34} />
              <div>
                <h1 className="font-display text-2xl font-extrabold leading-none tracking-tight md:text-3xl">{cfg.label}</h1>
                <div className="mt-1 text-[11px] text-mut">{cfg.note}</div>
              </div>
            </div>
            {/* what the paragraph used to say, as three facts you can scan */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="chip border-white/10 bg-white/[0.03] text-mut">{cfg.dex}</span>
              <span className="chip border-white/10 bg-white/[0.03] text-mut">{cfg.baseSymbol} pairs</span>
              <span className="chip border-white/10 bg-white/[0.03] text-mut">{cfg.nativeSymbol} gas</span>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {deploymentLive ? (
                <Link href="/create" className="btn-primary"><Rocket size={16} /> Launch on {cfg.label}</Link>
              ) : (
                <Link href="/chains" className="btn-primary"><Bolt size={16} /> Not deployed yet</Link>
              )}
              {!isMove && <Link href="/upcoming" className="btn-ghost"><Bolt size={15} /> Presales</Link>}
              {cfg.key === "elysium-mainnet" && <AddElysiumButton className="btn-ghost" />}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-5 sm:grid-cols-4 md:gap-7">
            {cfg.key === "elysium-mainnet" ? (
              <>
                <Hero label="Tokens" value={elysAll ? elysAll.total.toLocaleString("en-US") : "-"} title="Every token on Elysium, from every launchpad" />
                <Hero label="24h volume" value={elysAll ? fmtUsdCompact(elysAll.volume24hUsd) : "-"} />
                <Hero label="Launchpads" value={elysAll ? String(elysAll.launchpads) : "-"} />
                <Hero label={<><span className="only-elyspad">ElysPad launches</span><span className="not-elyspad">UniPad launches</span></>} value={tokens ? String(stats.count) : "-"} />
              </>
            ) : (
              <>
                <Hero label="Tokens" value={tokens ? String(stats.count) : "-"} />
                <Hero label="Market cap" value={stats.mcap.text} title={stats.mcap.title} />
                <Hero label="On curve" value={tokens ? String(stats.onCurve) : "-"} />
                <Hero label="Graduated" value={tokens ? String(stats.graduated) : "-"} />
              </>
            )}
          </div>
        </div>
      </section>

      {/* the chain's deployed contracts - verifiable, and out of the way until asked for */}
      <details className="glass group mb-4 p-4">
        <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-semibold text-mut transition hover:text-fg">
          <span className="text-acc transition group-open:rotate-90">›</span>
          {isMove ? "Contracts" : "Contracts & routers"}
          <span className="chip border-white/10 bg-white/[0.03] text-[10px]">{mv ? mv.network : `chain ${cfg.chainId}`}</span>
        </summary>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {contracts.filter(([, a]) => !!a).map(([label, a]) => (
            <div key={label} className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2">
              <div className="text-[10px] uppercase tracking-wide text-mut">{label}</div>
              <div className="mt-0.5 flex items-center gap-1.5">
                <span className="font-mono text-xs">{shortAddr(a)}</span>
                <button onClick={() => copy(label, a)} className="text-mut transition hover:text-acc" aria-label={`Copy ${label} address`}>
                  {copied === label ? <Check size={11} className="text-up" /> : <Copy size={11} />}
                </button>
                {addrUrl(a) && (
                  <a href={addrUrl(a)} target="_blank" rel="noreferrer" className="text-mut transition hover:text-acc" aria-label={`${label} on the explorer`}>
                    <ExternalLink size={11} />
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      </details>

      {/* sector tabs */}
      <div className="mb-2 flex gap-1 overflow-x-auto rounded-xl border border-white/[0.06] bg-white/[0.02] p-1">
        {[{ id: "all" as const, label: "All" }, ...SECTORS.map((s) => ({ id: s.id, label: s.label }))].map((c) => (
          <button key={c.id} onClick={() => setCat(c.id)} aria-pressed={cat === c.id} className="relative shrink-0 rounded-lg px-3.5 py-2 text-sm font-bold transition">
            {cat === c.id && <m.span layoutId="chain-cat-pill" className="absolute inset-0 rounded-lg bg-white/[0.08]" transition={{ type: "spring", stiffness: 400, damping: 32 }} />}
            <span className={clsx("relative", cat === c.id ? "text-acc" : "text-mut hover:text-fg")}>{c.label}</span>
          </button>
        ))}
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex rounded-xl border border-white/[0.06] bg-white/[0.02] p-1">
          {filters.map((f) => (
            <button key={f} onClick={() => setFilter(f)} aria-pressed={activeFilter === f} className="relative rounded-lg px-3.5 py-1.5 text-xs font-semibold capitalize transition">
              {activeFilter === f && <m.span layoutId="chain-filter-pill" className="absolute inset-0 rounded-lg bg-acc" transition={{ type: "spring", stiffness: 400, damping: 32 }} />}
              <span className={clsx("relative", activeFilter === f ? "text-ink" : "text-mut hover:text-fg")}>{f === "V3LP" ? "V3" : f === "V2PAIR" ? "V2" : f}</span>
            </button>
          ))}
        </div>
        {tokens && <span className="text-xs tabular-nums text-mut">{shown.length}/{tokens.length}</span>}
        <div className="ml-auto flex items-center gap-1 text-xs text-mut">
          <span className="mr-1">sort</span>
          {SORTS.map((s) => (
            <button key={s} onClick={() => setSort(s)} aria-pressed={sort === s} className={clsx("rounded-lg px-2.5 py-1 font-semibold capitalize transition", sort === s ? "bg-white/[0.06] text-acc" : "hover:text-fg")}>{s}</button>
          ))}
        </div>
      </div>

      {err && !tokens && <div className="glass border-danger/40 p-4 text-sm text-danger">Feed unavailable: {err}. The {cfg.label} RPC may be unreachable.</div>}
      {err && tokens && <div className="glass mb-3 border-warn/40 p-3 text-xs text-warn">Showing the last good data - refresh failed ({err}).</div>}

      {!tokens && !err && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => <TokenCardSkeleton key={i} curve={i % 2 === 0} />)}
        </div>
      )}

      {tokens && shown.length === 0 && (
        <div className="glass p-10 text-center text-sm">
          {tokens.length === 0 ? (
            <>
              <p className="text-mut">Nothing launched on {cfg.label} yet.</p>
              {deploymentLive ? (
                <Link href="/create" className="btn-primary mt-4 inline-flex"><Rocket size={15} /> Be the first</Link>
              ) : (
                <Link href="/chains" className="btn-primary mt-4 inline-flex"><Bolt size={15} /> Deployment pending</Link>
              )}
            </>
          ) : (
            <>
              {/* there ARE tokens - the filters just hide them, so offer the way out */}
              <p className="text-mut">No matches in {cfg.label}’s {tokens.length} tokens.</p>
              <button className="btn-ghost mt-4" onClick={() => { setCat("all"); setFilter("all"); }}>Clear filters</button>
            </>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((t, i) => (
          <Appear key={t.address} id={t.address} index={i} className="h-full">
            <TokenCard t={withMarket(t, marketBy.get(t.address.toLowerCase()), !!disc.data)} baseSymbol={cfg.baseSymbol} />
          </Appear>
        ))}
      </div>

      {/* Elysium: every launchpad's tokens (ElysPad's indexer) and router trading of any of them, under our own pad's */}
      {cfg.key === "elysium-mainnet" && <section className="mt-10" aria-label="All Elysium tokens"><ElysiumMarket /></section>}
      {/* ElysPad only (elyspad.unipad.club): copy Arc holdings to Elysium (shared component, its own gating) */}
      {cfg.key === "elysium-mainnet" && elyspad && <div className="mt-10"><MirrorHoldings dest="elysium" /></div>}
    </div>
  );
}

function Hero({ label, value, title }: { label: React.ReactNode; value: string; title?: string }) {
  return (
    <div className="text-center sm:text-left">
      <div className="font-display text-lg font-extrabold tabular-nums sm:text-xl" title={title || undefined}>{value}</div>
      <div className="label mt-0.5">{label}</div>
    </div>
  );
}

/** This chain's total market cap, through the one doctrine. The SAME CALL as `/`'s hero on
 *  purpose: it is the same sum over the same feed, and the reason both were wrong is that
 *  each had its own `reduce` and its own `fmtUsdCompact` rather than a shared rule. */
const heroMcap = (tokens: TokenSummary[] | null) =>
  readTotalUsd(tokens, (x) => x.mcapUsd, (x) => x.mcapBase, { pendingText: "-" });
