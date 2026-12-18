"use client";
import Link from "next/link";
import { useRef } from "react";
import { useAmbient, useMagnetic } from "@/components/MedalMotion";
import { ChainLogo } from "@/components/ChainLogo";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { Appear } from "@/lib/client/appear";
import { readUsd, totalUsd } from "@/lib/usd";
import { Rocket, Bolt, ArrowRight } from "@/components/icons";
import { ANNOUNCED, CHAINS, isDeployed } from "@/lib/chains";
import { SOON_NETWORKS, networkOf } from "@/lib/networks";
import { ChainStatusChip } from "@/components/ChainStatusChip";
import type { ChainSummary } from "@/app/api/chains/route";
import { StarknetChainCards, useStarknetDirectory } from "@/components/starknet/ChainEntries";

// The directory: one launchpad per blockchain, each with its own page, brand colour and
// live numbers. Everything here comes from the chain's OWN deployment - separate
// Launchpad, router, locker and presale vault contracts, not a shared registry.

export default function ChainsDirectory() {
  const { setChain } = useChain();
  // live networks' medallions breathe only while this grid is on screen (MedalMotion)
  const ambient = useRef<HTMLDivElement>(null);
  useAmbient(ambient);
  // ...and each card's logo is its own magnet for the pointer
  useMagnetic(ambient, { radius: 200, tilt: 22, rise: 4, lean: 5, scale: 0.1 });
  // /api/chains fans out a full token scan across EVERY network, so it is the most
  // expensive endpoint in the app - 30s, and a cached copy paints the directory instantly
  // on the way back from a chain page.
  const q = usePoll<{ chains: ChainSummary[] }>(withBase("/api/chains"), { every: 30000, persist: true });
  const chains = q.data?.chains ?? null;
  const err = q.error;

  // Live networks first, then by size - a directory that leads with unreachable chains
  // buries the ones you can actually use.
  // A chain whose pad is not deployed is listed under Coming soon below, never as a card that
  // opens a launchpad that cannot launch.
  const deployed = new Set(CHAINS.filter(isDeployed).map((c) => c.key));
  const ordered = [...(chains ?? [])].filter((c) => deployed.has(c.key)).sort(
    (a, b) => Number(b.live) - Number(a.live) || b.mcapUsd - a.mcapUsd || b.tokens - a.tokens || a.label.localeCompare(b.label),
  );

  // Starknet (STARKPad) counts as one of the networks, with its launches.
  const sn = useStarknetDirectory();
  const totals = (chains ?? []).reduce(
    (a, c) => ({ tokens: a.tokens + c.tokens, mcap: a.mcap + c.mcapUsd, live: a.live + (c.live ? 1 : 0) }),
    { tokens: 0, mcap: 0, live: 0 },
  );
  // The grand total spans every network, so it spans WETH, WBNB, WXPL and USDT0 - there is no
  // unit to fall back to, and a sum is unfounded the moment one chain in it is. `totalUsd`
  // carries both facts; lib/usd.ts decides that this one has to be withheld rather than
  // printed off ./server/prices' anchor.
  const allMcap = readUsd({ ...totalUsd(chains ?? [], (c) => c.mcapUsd, (c) => c.mcapBase), pendingText: "-" });

  return (
    <div>
      <section className="glass relative mb-5 overflow-hidden p-5 md:p-7">
        <div className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-acc/10 blur-3xl" />
        <div className="relative flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
          <div className="max-w-xl">
            <span className="chip mb-3 border-acc/30 bg-acc/10 text-acc">
              <span className="h-1.5 w-1.5 rounded-full bg-acc animate-pulseDot" />
              {chains ? `${totals.live + sn.networks} of ${chains.length + sn.networks} networks live` : "loading networks"}
            </span>
            <h1 className="font-display text-3xl font-extrabold leading-[1.1] tracking-tight md:text-[2.4rem]">
              One launchpad <span className="text-gradient">per chain</span>.
            </h1>
            
          </div>
          <div className="grid grid-cols-3 gap-5 md:gap-8">
            <Hero label="Networks" value={chains ? String(chains.length + sn.networks) : "-"} />
            <Hero label="Tokens" value={chains ? String(totals.tokens + sn.tokens) : "-"} />
            <Hero label="Market cap" value={chains ? allMcap.text : "-"} title={chains ? allMcap.title : ""} />
          </div>
        </div>
      </section>

      {err && !chains && <div className="glass border-danger/40 p-4 text-sm text-danger">Networks unavailable: {err}</div>}
      {err && chains && <div className="glass mb-3 border-warn/40 p-3 text-xs text-warn">Showing the last good data - refresh failed ({err}).</div>}

      {/* One grid for skeletons and cards, so the directory fills in place instead of a second
          grid appearing under the first (a 0.38 layout shift at tablet width). */}
      <div ref={ambient} data-ambient className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {!chains && !err && Array.from({ length: 6 }).map((_, i) => <ChainCardSkeleton key={i} />)}
        {ordered.map((c, i) => (
          <ChainCard key={c.key} c={c} index={i} share={(c.mcapUsd / (totals.mcap || 1)) * 100} onPick={setChain} />
        ))}
        {/* Starknet: its launchpad is STARKPad (a link into it) */}
        <StarknetChainCards />
      </div>
      {/* Known networks without our released contracts remain separate from usable deployments.
          Public infrastructure is not proof that our launch workflow is ready. */}
      {SOON_NETWORKS.length > 0 && (
        <div className="mt-6">
          <div className="label mb-2">Coming soon</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {SOON_NETWORKS.map((n) => {
              const a = ANNOUNCED.find((x) => x.key === n.key);
              return (
                <div key={n.key} aria-disabled={n.key === "arc-mainnet" ? undefined : true} className="glass flex items-center gap-3 p-4">
                  <ChainLogo chainKey={n.key} color={n.color} size={34} muted label={n.label} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-display text-sm font-bold text-white/60">{n.label}</div>
                    {a && <div className="truncate text-[11px] text-mut" title={`${a.venue} · ${a.status}`}>{a.venue}</div>}
                    {/* The network's OWN mainnet date gets its own line; it never replaces the
                        Coming soon chip, since a chain going live says nothing about our contracts. */}
                    {a?.launchDate && <div className="mt-0.5 whitespace-nowrap text-[10px] font-semibold text-acc2">{mainnetDate(a.launchDate)}</div>}
                  </div>
                  <ChainStatusChip badge="soon" />
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="glass mt-5 flex flex-wrap items-center justify-center gap-4 p-5 text-center">
        <h2 className="font-display text-lg font-bold">Choose an available network</h2>
        <Link href="/create" className="btn-primary"><Rocket size={16} /> Launch a token</Link>
      </div>
    </div>
  );
}

/**
 * ONE NETWORK'S CARD. Split out of the map so its dollar figure can be decided before the
 * markup rather than inside it: `mcapUsd` is a sum of `<quote units> * <the quote asset's USD
 * price>` over every launch here, and with that reference refused it is a multiple of
 * ./server/prices' fixed anchor. `lib/usd.ts` is the one place that decides what to print.
 */
function ChainCard({ c, index, share, onPick }: { c: ChainSummary; index: number; share: number; onPick: (key: string) => void }) {
  const mcap = readUsd({ data: c, usd: c.mcapUsd, base: c.mcapBase, quoteSymbol: c.quoteSymbol });
  const pct = share.toFixed(1);
  return (
    <Appear id={`chain:${c.key}`} index={index} className="h-full">
      <Link
        href={`/chain/${c.key}`}
        onClick={() => onPick(c.key)}
        data-tilt
        className="glass card-link group relative flex h-full flex-col overflow-hidden p-4 hover:shadow-glow"
        style={{ borderColor: `${c.color}33`, ["--i" as string]: index }}
      >
        {/* chain-brand glow */}
        <div className="pointer-events-none absolute -right-10 -top-10 h-32 w-32 rounded-full blur-3xl transition-opacity group-hover:opacity-80"
          style={{ backgroundColor: `${c.color}22` }} />

        <div className="relative flex items-start gap-3">
          <span data-magnet className="block shrink-0"><span className="magnet-body"><ChainLogo chainKey={c.key} color={c.color} size={38} muted={!c.live} live={c.live} /></span></span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate font-display font-bold">{c.label}</span>
              {networkOf(c.key) && <ChainStatusChip network={networkOf(c.key)} />}
              {/* status is never colour-only - the dot is paired with a word */}
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${c.live ? "bg-up animate-pulseDot" : "bg-danger"}`} aria-hidden />
              <span className={`shrink-0 text-[10px] font-semibold uppercase tracking-wide ${c.live ? "text-up" : "text-danger"}`}>
                {c.live ? "live" : "offline"}
              </span>
            </div>
            <div className="truncate text-[11px] text-mut">{c.live ? c.note : "RPC unreachable - data may be stale"}</div>
          </div>
          <ArrowRight size={16} className="mt-1 shrink-0 text-mut transition group-hover:translate-x-0.5" style={{ color: c.color }} />
        </div>

        <div className="relative mt-3 grid grid-cols-3 gap-2 text-center">
          <Mini label="Tokens" value={String(c.tokens)} />
          <Mini label="Graduated" value={String(c.graduated)} />
          <Mini label="Mcap" value={mcap.text} title={mcap.title} />
        </div>

        {/* this network's share of all market cap on the launchpad - the directory's
            one comparative reading, and it costs a single div. The RATIO survives an
            unread reference in a way the figures do not, but only up to a point: each
            chain converts at its own asset's rate, so an anchored chain's slice is the
            anchor's shape and the tooltip says so rather than implying a measurement. */}
        <div
          className="relative mt-2.5 h-1 w-full overflow-hidden rounded-full bg-white/[0.06]"
          title={mcap.title ? `${pct}% of all market cap. ${mcap.title}` : `${pct}% of all market cap`}
        >
          <div className="h-full rounded-full" style={{ width: `${Math.min(100, share)}%`, backgroundColor: c.color }} />
        </div>

        <div className="relative mt-3 min-h-[22px]">
          {c.topSymbols.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {c.topSymbols.map((s) => (
                <span key={s} className="chip border-white/10 bg-white/[0.03] font-mono text-[10px] text-mut">${s}</span>
              ))}
            </div>
          )}
        </div>

        <div className="relative mt-auto flex items-center gap-2 border-t border-white/[0.06] pt-2.5 text-[11px] text-mut">
          <span className="chip min-w-0 border-white/10 bg-white/[0.03]" title={c.dex}>
            <span className="truncate">{c.dex}</span>
          </span>
          <span className="chip shrink-0 whitespace-nowrap border-white/10 bg-white/[0.03]">{c.network ?? `chain ${c.chainId}`}</span>
          {c.presale && <span className="chip shrink-0 whitespace-nowrap border-acc2/30 bg-acc2/10 text-acc2"><Bolt size={9} /> presales</span>}
        </div>
      </Link>
    </Appear>
  );
}

/** "2026-09-16" -> "Mainnet Sep 16". A fixed date, so it never goes stale once it passes -
 *  and it names the NETWORK's launch, which is why the word "mainnet" stays in the string. */
function mainnetDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  return `Mainnet ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`;
}

function Hero({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="text-center sm:text-left">
      <div className="font-display text-xl font-extrabold tabular-nums sm:text-2xl" title={title || undefined}>
        {value}
      </div>
      <div className="label mt-0.5">{label}</div>
    </div>
  );
}

function Mini({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-1.5" title={title || undefined}>
      <div className="font-mono text-xs font-bold tabular-nums">{value}</div>
      <div className="text-[9px] uppercase tracking-wide text-mut">{label}</div>
    </div>
  );
}

/** Mirrors the real card's structure so the directory does not resize when it lands. */
function ChainCardSkeleton() {
  const bar = "skeleton rounded-md";
  return (
    <div className="glass flex h-full flex-col p-4">
      <div className="flex items-start gap-3">
        <div className="skeleton h-[38px] w-[38px] shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className={`${bar} h-4 w-1/2`} />
          <div className={`${bar} h-3 w-2/3`} />
        </div>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        {Array.from({ length: 3 }).map((_, i) => <div key={i} className={`${bar} h-[38px]`} />)}
      </div>
      <div className={`${bar} mt-2.5 h-1 w-full`} />
      <div className="mt-3 min-h-[22px] flex gap-1">
        <div className={`${bar} h-[18px] w-12`} />
        <div className={`${bar} h-[18px] w-12`} />
      </div>
      <div className="mt-auto flex gap-2 border-t border-white/[0.06] pt-2.5">
        <div className={`${bar} h-[18px] w-16`} />
        <div className={`${bar} h-[18px] w-16`} />
      </div>
    </div>
  );
}
