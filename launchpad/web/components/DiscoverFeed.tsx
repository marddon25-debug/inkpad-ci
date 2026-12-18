"use client";
// Discover: ONE feed of every launch on every live network (/api/discover), filtered by logo
// chips instead of a chain switcher. Each card opens the token on its own network. Used by
// UniPad's home and UniPad's hub, so both sites browse the same way.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { TokenCard, TokenCardSkeleton } from "@/components/TokenCard";
import { NetworkChips, usePadHostname } from "@/components/NetworkPicker";
import { EmptyState } from "@/components/ui";
import { Rocket, Search, Sliders } from "@/components/icons";
import { usePoll } from "@/lib/client/poll";
import { Appear } from "@/lib/client/appear";
import { withBase } from "@/lib/basePath";
import { SECTORS, type SectorId } from "@/lib/sectors";
import { networkOf } from "@/lib/networks";
import type { DiscoverAnswer, DiscoverToken } from "@/app/api/discover/route";
import { QuickBuy } from "@/components/relay/QuickBuy";
import { LearnMore } from "@/components/LearnMore";
import { sortTokens, type DiscoverSort } from "@/lib/tokenStats";
import { openSearch } from "@/components/SearchPalette";

type Sort = DiscoverSort | "bonding";
type Venue = "all" | "V3LP" | "V2PAIR" | "CURVE" | "graduated";
// The ranking each tab applies, stated under the tabs so the order is never a mystery. The Hot
// formula itself is documented in lib/tokenStats.ts (hotScore).
const SORTS: { id: Sort; label: string; rule: string }[] = [
  { id: "trending", label: "Trending", rule: "Volume, turnover against market cap, holders and live trading. Wash and few-wallet volume counts less. Hover a card for why." },
  { id: "hot", label: "Hot", rule: "Volume, buy pressure, new buyers and recency. Dev sells and one-wallet holdings lower it." },
  { id: "new", label: "New", rule: "Newest launches first. Under 24h old is marked New." },
  { id: "top", label: "Top mcap", rule: "By market cap in USD." },
  { id: "kyc", label: "KYC", rule: "Only tokens whose team passed the platform's paid KYC review, hottest first." },
  { id: "bonding", label: "Bonding", rule: "Bonding-curve launches closest to graduation first." },
];
const SORT_IDS = new Set<string>(SORTS.map((x) => x.id));
const VENUES: { id: Venue; label: string }[] = [
  { id: "all", label: "Any market" }, { id: "CURVE", label: "Bonding curve" }, { id: "V3LP", label: "V3 pool" }, { id: "V2PAIR", label: "V2 pair" }, { id: "graduated", label: "Graduated" },
];
const PAGE = 24;

/** The all-networks feed, shared (one cached poll for every surface that reads it). */
export function useDiscover(enabled = true) {
  return usePoll<DiscoverAnswer>(enabled ? withBase("/api/discover") : null, { every: 20_000, persist: true });
}

/** Does this look like a token address on some chain (EVM, Starknet/Sui/Aptos, Stellar, NEAR)? */
const looksLikeAddress = (q: string) => /^0x[0-9a-fA-F]{20,64}$/.test(q) || /^C[A-Z2-7]{55}$/.test(q) || /^[a-z0-9_-]+\.(near|testnet)$/.test(q);

export function DiscoverFeed({ id = "launches", title = "Discover" }: { id?: string; title?: string }) {
  const feed = useDiscover();
  const pad = usePadHostname();
  const [net, setNet] = useState("all");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("trending");
  const [filters, setFilters] = useState(false);
  const [sector, setSector] = useState<"all" | SectorId>("all");
  const [venue, setVenue] = useState<Venue>("all");
  const [limit, setLimit] = useState(PAGE);

  // A shared link can carry the search and the network (?q=…&net=…).
  useEffect(() => {
    try {
      const u = new URLSearchParams(window.location.search);
      const qq = u.get("q");
      const nn = u.get("net");
      const ss = u.get("sort");
      if (qq) setQ(qq);
      if (nn && networkOf(nn)) setNet(nn);
      if (ss && SORT_IDS.has(ss)) setSort(ss as Sort);
    } catch { /* no URL */ }
  }, []);

  // STARKPad lives on starkpad.fun: UniPad's hosts do not list it (next.config.js host rules).
  const all = feed.data?.tokens ?? null;
  const tokens = useMemo(() => (all && pad ? all.filter((t) => t.family !== "starknet") : all), [all, pad]);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const t of tokens ?? []) c[t.chain] = (c[t.chain] ?? 0) + 1;
    return c;
  }, [tokens]);
  const missing = (feed.data?.sources ?? []).filter((s) => !s.ok && !(pad && s.key.startsWith("starknet"))).length;

  const shown = useMemo(() => {
    if (!tokens) return [];
    const needle = q.trim().toLowerCase();
    const list = tokens.filter((t) => {
      if (net !== "all" && t.chain !== net) return false;
      if (needle && !`${t.name} ${t.symbol} $${t.symbol} ${t.address} ${t.coinType ?? ""}`.toLowerCase().includes(needle)) return false;
      if (sector !== "all" && t.sector !== sector) return false;
      if (venue === "graduated") return t.graduated;
      if (venue === "CURVE") return t.mode === "CURVE" && !t.graduated;
      if (venue !== "all") return t.mode === venue;
      return true;
    });
    if (sort !== "bonding") return sortTokens(list, sort);
    return [...list].sort((a, b) => {
      const ab = a.mode === "CURVE" && !a.graduated ? a.progressBps : -1;
      const bb = b.mode === "CURVE" && !b.graduated ? b.progressBps : -1;
      return bb - ab;
    });
  }, [tokens, net, q, sector, venue, sort]);

  const filtering = net !== "all" || q.trim() !== "" || sector !== "all" || venue !== "all";
  const clear = () => { setNet("all"); setQ(""); setSector("all"); setVenue("all"); };
  const needle = q.trim();
  const linkFor = (t: DiscoverToken) => ({ href: t.href, external: false });

  return (
    <section aria-labelledby={`${id}-title`}>
      <div id={id} className="mb-3 flex scroll-mt-24 items-end justify-between gap-3">
        <h2 id={`${id}-title`} className="section-title flex items-center gap-2.5">
          {title}
          {tokens && !feed.error && <span className="chip-live">live</span>}
        </h2>
        {tokens && <span className="num text-[12px] text-mut">{shown.length} of {tokens.length}</span>}
      </div>

      <div className="mb-3 flex gap-2">
        <label className="relative block min-w-0 flex-1">
          <span className="sr-only">Search every network</span>
          <Search size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-mut" />
          <input value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }} placeholder="Search name, ticker or address on any network" className="input h-11 pl-10" spellCheck={false} autoCapitalize="none" />
        </label>
        <button type="button" onClick={() => setFilters((v) => !v)} aria-expanded={filters} aria-controls={`${id}-filters`} title="Filters"
          className={clsx("nav-control grid h-11 w-11 shrink-0 place-items-center", (filters || sector !== "all" || venue !== "all") && "text-acc")}>
          <Sliders size={16} />
          <span className="sr-only">Filters</span>
        </button>
      </div>
      {q.trim().length >= 2 && (
        <button type="button" onClick={() => openSearch(q.trim())} className="-mt-1 mb-3 text-[12px] font-semibold text-acc hover:underline">
          {shown.length ? "Also search every chain" : "Not launched here? Search every chain"} for “{q.trim()}” →
        </button>
      )}

      <div className="tabs mb-3" role="tablist" aria-label="Rank by">
        {SORTS.map((s) => (
          <button key={s.id} type="button" role="tab" aria-selected={sort === s.id} onClick={() => { setSort(s.id); setLimit(PAGE); }} className="tab" title={s.rule}>
            {s.label}
            {s.id === "kyc" && tokens && <span className="tab-count">{tokens.filter((t) => t.kyc).length}</span>}
          </button>
        ))}
      </div>

      <NetworkChips value={net} onChange={(k) => { setNet(k); setLimit(PAGE); }} counts={tokens ? counts : undefined} />

      {/* (rendered only when open: a `hidden` attribute loses to the grid utility's display) */}
      {filters && <div id={`${id}-filters`} className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <select aria-label="Sector" value={sector} onChange={(e) => setSector(e.target.value as "all" | SectorId)} className="input h-11">
          <option value="all">All sectors</option>
          {SECTORS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        <select aria-label="Market type" value={venue} onChange={(e) => setVenue(e.target.value as Venue)} className="input h-11">
          {VENUES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
        </select>
        {filtering && <button type="button" onClick={clear} className="btn-ghost h-11">Clear</button>}
      </div>}

      {missing > 0 && tokens && <p className="hint mt-2">{missing === 1 ? "One network" : `${missing} networks`} did not answer just now; showing their last known launches.</p>}
      {feed.error && !tokens && <div role="alert" className="glass mt-3 border-danger/40 p-4 text-sm text-danger">The feed is unavailable right now. Retrying automatically.</div>}

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {!tokens && !feed.error && Array.from({ length: 6 }).map((_, i) => <TokenCardSkeleton key={i} curve={i % 2 === 0} />)}
        {shown.slice(0, limit).map((t, i) => {
          const to = linkFor(t);
          return (
            <Appear key={`${t.chain}:${t.address}`} id={`${t.chain}:${t.address}`} index={i} className="h-full">
              <div className="group/qb relative h-full">
                <TokenCard t={t} baseSymbol={t.baseSymbol} href={to.href} external={to.external} chain={t.chain} why={t.trend?.why || undefined} />
                {/* Quick-buy (wallet layer): pay on the launch's chain or from any chain via Relay. */}
                <QuickBuy t={t} className="!absolute bottom-3 right-3 z-10 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/qb:opacity-100 [@media(hover:hover)]:focus-within:opacity-100" />
              </div>
            </Appear>
          );
        })}
      </div>

      {tokens && shown.length > limit && (
        <div className="mt-4 flex justify-center">
          <button type="button" onClick={() => setLimit((n) => n + PAGE)} className="btn-ghost">Show more</button>
        </div>
      )}

      {tokens && shown.length === 0 && (
        <div className="glass mt-1">
          {needle && looksLikeAddress(needle) ? (
            <EmptyState icon={<Search size={20} />} title="Not launched here"
              hint="No launch on any network matches that address. The terminal reads any token on any chain."
              action={<Link prefetch={false} href={`/terminal/${needle}`} className="btn-primary">Open in terminal</Link>} />
          ) : sort === "kyc" ? (
            <EmptyState icon={<Search size={20} />} title="No KYC tokens yet"
              hint={<>Creators apply from their token&apos;s page. <LearnMore to="kyc" /></>} />
          ) : filtering ? (
            <EmptyState icon={<Search size={20} />} title="No launches match" hint="Try another network, search or filter."
              action={<button type="button" onClick={clear} className="btn-ghost">Clear search and filters</button>} />
          ) : (
            <EmptyState icon={<Rocket size={20} />} title="Nothing launched yet" hint="Launches show up here the moment they open."
              action={<Link href="/create" className="btn-primary">Launch the first</Link>} />
          )}
        </div>
      )}
    </section>
  );
}
