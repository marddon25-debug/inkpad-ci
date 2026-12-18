"use client";
// Network choice as LOGOS, not a dropdown: the Launch flow's first step (a grid of 3D tiles) and
// the network RAIL (Discover, the live board, Swap): one horizontally scrolling row of 3D chips
// with snap, edge fades and arrow keys on desktop. The rail is the ONLY place a page lists
// networks; the hub and home carry no network sections of their own. Both read lib/networks.ts, so
// live and Coming soon chains look and read the same on every page. A Coming soon chain is shown,
// muted, at the end, and can never be picked.
import Link from "next/link";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { ChainLogo } from "@/components/ChainLogo";
import { ChainStatusChip } from "@/components/ChainStatusChip";
import { ArrowLeft, ArrowRight, Check } from "@/components/icons";
import { useAmbient, useMagnetic } from "@/components/MedalMotion";
import { withBase } from "@/lib/basePath";
import { useChain } from "@/components/ChainProvider";
import { CHAINS, isDeployed, swapRouterFor } from "@/lib/chains";
import { ALL_NETWORKS, LIVE_NETWORKS, STARKPAD_ORIGIN, isPadHostname, type Network } from "@/lib/networks";
import { arcOnlyFilter } from "@/lib/arcOnly";
import { crossSiteUrl } from "@/lib/site";

const noSub = () => () => {};
/** On UniPad's hosts (pad.club / pad.cc). False on the server and the first render. */
export function usePadHostname(): boolean {
  return useSyncExternalStore(noSub, () => isPadHostname(window.location.hostname), () => false);
}

/** The networks this host lists: UniPad's hosts leave STARKPad out (it is its own site,
 *  starkpad.fun, per the host rules in next.config.js). */
export function useHostNetworks(list: Network[]): Network[] {
  const pad = usePadHostname();
  return pad ? list.filter((n) => n.family !== "starknet") : list;
}

/** Where a network's link goes from this host: STARKPad opens on starkpad.fun from UniPad's hosts. */
export function useNetworkLink(): (n: Network, path: string) => { href: string; external: boolean } {
  const pad = usePadHostname();
  return (n, path) => (n.family === "starknet" && pad ? { href: `${STARKPAD_ORIGIN}${withBase(path)}`, external: true } : { href: path, external: false });
}

/** A link that is a plain <a> for another site and a <Link> inside this one. */
export function NetLink({ to, className, children, onClick, title, tilt = false, pressed }: { to: { href: string; external: boolean }; className?: string; children: React.ReactNode; onClick?: () => void; title?: string; tilt?: boolean; pressed?: boolean }) {
  // `tilt`: a [data-tilt] host, so the logo medallion inside leans toward the pointer (MedalMotion)
  const t = tilt ? { "data-tilt": "" } : {};
  const a = pressed !== undefined ? { "aria-current": pressed ? ("true" as const) : undefined } : {};
  if (to.external) return <a href={to.href} className={className} onClick={onClick} title={title} {...t} {...a}>{children}</a>;
  return <Link href={to.href} className={className} onClick={onClick} title={title} {...t} {...a}>{children}</Link>;
}

/**
 * THE NETWORK RAIL: a horizontally scrolling row of chips. Smooth scroll with proximity snap, a
 * fade on whichever edge has more to scroll (CSS mask, so it works on any background), and round
 * arrow keys on a desktop pointer (CSS shows them only for a fine pointer from 640 px). The
 * selected chip (`[aria-pressed=true]`) is scrolled into view when the choice changes, without
 * moving the page. Edge state is read once per frame at most, on scroll and on resize.
 */
export function ChipRail({ label, children, selected, className }: { label: string; children: React.ReactNode; selected?: string; className?: string }) {
  const rail = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const sync = useCallback(() => {
    const t = track.current, r = rail.current;
    if (!t || !r) return;
    const start = t.scrollLeft > 2;
    const end = t.scrollLeft + t.clientWidth < t.scrollWidth - 2;
    r.toggleAttribute("data-more-start", start);
    r.toggleAttribute("data-more-end", end);
  }, []);
  useEffect(() => {
    const t = track.current;
    if (!t) return;
    let raf = 0;
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; sync(); }); };
    sync();
    t.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onScroll) : null;
    ro?.observe(t);
    return () => { t.removeEventListener("scroll", onScroll); ro?.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, [sync]);
  // keep the chosen chip in view (horizontal only: the page never jumps)
  const first = useRef(true);
  useEffect(() => {
    const t = track.current;
    const initial = first.current;
    first.current = false;
    if (!t) return;
    const chip = t.querySelector<HTMLElement>('[aria-pressed="true"], [aria-current="true"]');
    if (!chip) return;
    const left = chip.getBoundingClientRect().left - t.getBoundingClientRect().left + t.scrollLeft;
    const right = left + chip.offsetWidth;
    if (left >= t.scrollLeft + 24 && right <= t.scrollLeft + t.clientWidth - 24) return;
    const smooth = !initial && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    t.scrollTo({ left: Math.max(0, left - 32), behavior: smooth ? "smooth" : "auto" });
  }, [selected]);
  const page = (dir: 1 | -1) => {
    const t = track.current;
    if (!t) return;
    t.scrollBy({ left: dir * Math.max(160, t.clientWidth * 0.75), behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  return (
    <div ref={rail} className={clsx("chip-rail", className)}>
      <button type="button" tabIndex={-1} aria-hidden className="chip-rail-arrow is-prev" onClick={() => page(-1)}><ArrowLeft size={15} /></button>
      <div ref={track} className="chip-rail-track" role="group" aria-label={label}>
        {children}
      </div>
      <button type="button" tabIndex={-1} aria-hidden className="chip-rail-arrow is-next" onClick={() => page(1)}><ArrowRight size={15} /></button>
    </div>
  );
}

/**
 * The Launch flow's first step: every network as a logo tile. An app chain (EVM / Move) is picked
 * in place (`onPick`); a network with its own launch page (STARKPad, NEAR, Stellar) links there.
 * Coming soon chains follow the live ones, muted and disabled.
 */
export function NetworkGrid({ selected, onPick, label = "Pick a network", showSoon = true, mainnetOnly = false }: {
  selected?: string;
  onPick: (n: Network) => void;
  label?: string;
  showSoon?: boolean;
  /** Only live mainnets (the create flow: no testnets, no Coming soon). */
  mainnetOnly?: boolean;
}) {
  const link = useNetworkLink();
  const hostLive = useHostNetworks(LIVE_NETWORKS);
  const live = mainnetOnly ? hostLive.filter((n) => n.mainnet) : hostLive;
  // One entry per network that is coming (its mainnet), compact, after the live ones.
  const soon = useHostNetworks(SOON_CHIPS);
  const ref = useRef<HTMLDivElement>(null);
  useAmbient(ref);
  // each tile's logo is its own magnet: the ones near the pointer lean toward it
  useMagnetic(ref, { radius: 140, tilt: 22, rise: 3, lean: 3, scale: 0.14 });
  return (
    <div role="group" aria-label={label}>
      <div ref={ref} data-ambient className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {live.map((n, i) => {
          const on = n.key === selected;
          const body = (
            <>
              <span data-magnet className="block shrink-0" style={{ ["--i" as string]: i }}>
                <span className="magnet-body">
                  <ChainLogo chainKey={n.key} color={n.color} size={20} label={n.label} live tilt={false} />
                </span>
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold text-fg">{n.label}</span>
                <span className="mt-0.5 flex items-center gap-1">
                  <ChainStatusChip network={n} />
                  {n.product && <span className="truncate text-[10px] font-semibold text-mut">{n.product}</span>}
                </span>
              </span>
              {on && <span className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-acc text-ink"><Check size={10} /></span>}
            </>
          );
          const cls = "net-tile flex min-h-[52px] min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-2 text-left";
          if (n.appChain) return <button key={n.key} type="button" aria-pressed={on} onClick={() => onPick(n)} className={cls}>{body}</button>;
          return <NetLink key={n.key} to={link(n, n.createHref)} className={cls} title={`Launch on ${n.label}`}>{body}</NetLink>;
        })}
      </div>
      {showSoon && soon.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5" aria-label="Coming soon">
          {soon.map((n) => (
            <li key={n.key} aria-disabled="true" title={`${n.label}: Coming soon`}
              className="net-chip is-soon !min-h-[32px] !py-1 !pl-1.5 !pr-2 !text-[12px]">
              <ChainLogo bare chainKey={n.key} color={n.color} size={16} muted label={n.label} />
              {n.label}
              <ChainStatusChip badge="soon" />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Discover's network filter: "All networks" plus one logo chip per live network (with its token
 * count when known). Coming soon chains trail the row, muted and not clickable.
 */
export function NetworkChips({ value, onChange, counts, showSoon = true }: {
  value: string; // "all" or a network key
  onChange: (key: string) => void;
  counts?: Record<string, number>;
  showSoon?: boolean;
}) {
  const live = useHostNetworks(LIVE_NETWORKS);
  const soon = useHostNetworks(SOON_CHIPS);
  return (
    <ChipRail label="Network" selected={value}>
      <button type="button" onClick={() => onChange("all")} aria-pressed={value === "all"} className="net-chip is-text">
        All networks
      </button>
      {live.map((n) => (
        <button key={n.key} type="button" onClick={() => onChange(n.key)} aria-pressed={value === n.key} title={n.label}
          className="net-chip sheen-host overflow-hidden">
          <span className="sheen" aria-hidden />
          <ChainLogo chainKey={n.key} color={n.color} size={18} shape="coin" label={n.label} tilt={false} />
          {n.label}
          {counts && counts[n.key] !== undefined && <span className="net-chip-count">{counts[n.key]}</span>}
        </button>
      ))}
      {showSoon && soon.length > 0 && <span className="chip-rail-sep" aria-hidden />}
      {showSoon && soon.map((n) => (
        <span key={n.key} aria-disabled="true" title={`${n.label}: Coming soon`} className="net-chip is-soon">
          <ChainLogo bare chainKey={n.key} color={n.color} size={18} muted label={n.label} />
          {n.label}
          <ChainStatusChip badge="soon" />
        </span>
      ))}
    </ChipRail>
  );
}

// The Coming soon chains a filter row shows: one per network (mainnets), not every pending testnet.
const SOON_CHIPS = ALL_NETWORKS.filter((n) => n.status === "soon" && n.mainnet);

// ARC-ONLY: swap lists only Arc here too (starkTrade below reads LIVE_NETWORKS, already Arc-only).
// (Elysium is listed now and has a swap router, but it trades on its own page, /swap/elysium - linked below once)
const SWAP_CHAINS = arcOnlyFilter(CHAINS.filter((c) => isDeployed(c) && !!swapRouterFor(c) && c.key !== "elysium-mainnet"));
/** The chains /swap serves (its network row). Any other site-wide pick (e.g. Elysium) must not leak into "Swap on Arc". */
export const SWAP_CHAIN_KEYS: readonly string[] = SWAP_CHAINS.map((c) => c.key);

/** Swap's network row: the chains with a swap router, picked in the page; STARKPad trades on its own page. */
export function SwapNetworks({ elysium = false }: { elysium?: boolean } = {}) {
  const { chain, setChain } = useChain();
  // Elysium's swap lives on elysium.unipad.club: from UniPad's hosts the chip opens it there (theme and logo)
  const elysHref = useSyncExternalStore(noSub, () => crossSiteUrl("elysium-mainnet", location.hostname, withBase("/swap/elysium")) ?? "/swap/elysium", () => "/swap/elysium");
  const router = useRouter();
  const netLink = useNetworkLink();
  const starkTrade = useHostNetworks(LIVE_NETWORKS).filter((n) => n.family === "starknet");
  return (
    <ChipRail label="Network" selected={elysium ? "elysium-mainnet" : chain} className="mb-3">
      {SWAP_CHAINS.map((c) => (
        // On /swap/elysium a chain chip takes you back to /swap on that chain (and isn't the highlighted one).
        <button key={c.key} type="button" onClick={() => {
            // on the Elysium site, Arc's swap is unipad.club's (lib/site.ts crossSiteUrl)
            const away = elysium ? crossSiteUrl(c.key, location.hostname, withBase("/swap")) : null;
            if (away) { location.assign(away); return; }
            setChain(c.key); if (elysium) router.push("/swap");
          }} aria-pressed={!elysium && chain === c.key} title={c.label}
          className="net-chip sheen-host overflow-hidden">
          <span className="sheen" aria-hidden />
          <ChainLogo chainKey={c.key} color={c.color} label={c.label} size={18} shape="coin" tilt={false} /> {c.label}
        </button>
      ))}
      {/* Elysium trades on its own page (any launchpad's pools via UniElysiumRouter), not a served chain of this swap */}
      <Link href={elysHref} className="net-chip" title="Elysium" aria-pressed={elysium} aria-current={elysium ? "page" : undefined}>
        <ChainLogo chainKey="elysium-mainnet" color="#5ee9c5" label="Elysium" size={18} shape="coin" tilt={false} /> Elysium
      </Link>
      {starkTrade.map((n) => (
        <NetLink key={n.key} to={netLink(n, "/starknet#trade")} className="net-chip">
          <ChainLogo chainKey={n.key} color={n.color} label={n.label} size={18} shape="coin" tilt={false} /> {n.label}
        </NetLink>
      ))}
    </ChipRail>
  );
}
