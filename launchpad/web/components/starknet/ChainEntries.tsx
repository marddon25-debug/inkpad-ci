"use client";
// Starknet as one of the launchpad's chains, outside STARKPad itself: the entries that the chain
// directory (/chains), the home page, /dev, the terminal and the portfolio show. Each is a link INTO
// STARKPad (/starknet), which is its own product. Light on purpose: no wallet or starknet.js code,
// one small summary request (/api/starknet/launches?summary=1) where numbers are shown.
import Link from "next/link";
import { useSyncExternalStore } from "react";
import { ChainLogo } from "@/components/ChainLogo";
import { ArrowRight } from "@/components/icons";
import { STARKNET_LIVE, starknetTokenHref, type StarknetConfig } from "@/lib/starknet/deployments";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtPrice } from "@/lib/format";
import { TokenAvatar } from "@/components/TokenAvatar";
import { LearnMore } from "@/components/LearnMore";
import { ARC_ONLY } from "@/lib/arcOnly";

const noSub = () => () => {};
/** The Starknet entries this host lists: none on pad.cc (the nav hides STARKPad there too). */
function useListed(): typeof STARKNET_LIVE {
  const hidden = useSyncExternalStore(noSub, () => /(^|\.)pad\.(cc|club)$/i.test(window.location.hostname), () => false);
  return hidden ? [] : STARKNET_LIVE;
}

export interface StarknetSummary {
  stats: { count: number | null; external?: number; strkUsd: number; liquidityUsd: number; locked?: { usd: number; read: number; of: number; at: number } | null; feeBps: number };
  newest: { token: string; symbol: string; name: string }[];
}

/** STARKPad's directory numbers (shared, cached 30 s client side). */
export function useStarknetSummary(enabled = true): StarknetSummary | null {
  const listed = useListed();
  const q = usePoll<StarknetSummary>(enabled && listed.length ? withBase("/api/starknet/launches?summary=1") : null, { every: 30_000, persist: true });
  // Only a well-formed answer (an older server, or a cached copy of another shape, must never
  // take the page that shows this card down).
  const d = q.data;
  return d && d.stats && (typeof d.stats.count === "number" || d.stats.count === null) && Array.isArray(d.newest) ? d : null;
}

function Badge({ s }: { s: StarknetConfig }) {
  return (
    <span className="shrink-0 rounded px-1 py-px text-[9px] font-bold uppercase tracking-wide" style={{ color: s.color, border: `1px solid ${s.color}55` }}>
      {s.product}
    </span>
  );
}

/** /chains hero: the Starknet networks this host lists and their launches (counted with the rest). */
export function useStarknetDirectory(): { networks: number; tokens: number } {
  const listed = useListed();
  const d = useStarknetSummary();
  return { networks: listed.length, tokens: listed.length ? d?.stats.count ?? 0 : 0 };
}

/** /chains: Starknet's card next to the EVM / Move launchpads, linking into STARKPad. */
export function StarknetChainCards() {
  const d = useStarknetSummary();
  const listed = useListed();
  return (
    <>
      {listed.map((s) => (
        <Link key={s.key} href={s.href} data-tilt className="glass card-link group relative flex h-full flex-col overflow-hidden p-4 hover:shadow-glow" style={{ borderColor: `${s.color}33` }}>
          <div className="pointer-events-none absolute -right-10 -top-10 h-32 w-32 rounded-full blur-3xl" style={{ backgroundColor: `${s.color}22` }} />
          <div className="relative flex items-start gap-3">
            <span data-magnet className="block shrink-0"><span className="magnet-body"><ChainLogo chainKey={s.key} color={s.color} size={38} live /></span></span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate font-display font-bold">{s.label}</span>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-up animate-pulseDot" aria-hidden />
                <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-up">live</span>
                <Badge s={s} />
              </div>
              <div className="truncate text-[11px] text-mut">{s.note}</div>
            </div>
            <ArrowRight size={16} className="mt-1 shrink-0 transition group-hover:translate-x-0.5" style={{ color: s.color }} />
          </div>
          <div className="relative mt-3 grid grid-cols-3 gap-2 text-center">
            <Mini label="Launches" value={d ? (d.stats.count === null ? "-" : String(d.stats.count)) : "…"} />
            <Mini label="LP lock" value="Forever" />
            <Mini label="STRK" value={d?.stats.strkUsd ? fmtPrice(d.stats.strkUsd) : d ? "-" : "…"} />
          </div>
          <div className="relative mt-3 min-h-[22px]">
            {d && d.newest.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {d.newest.slice(0, 4).map((t) => (
                  <span key={t.token} className="chip border-white/10 bg-white/[0.03] font-mono text-[10px] text-mut"><TokenAvatar symbol={t.symbol} address={t.token} size={12} />${t.symbol}</span>
                ))}
              </div>
            )}
          </div>
          <div className="relative mt-auto flex items-center gap-2 border-t border-white/[0.06] pt-2.5 text-[11px] text-mut">
            <span className="chip min-w-0 border-white/10 bg-white/[0.03]"><span className="truncate">{s.dex}</span></span>
            <span className="chip border-white/10 bg-white/[0.03]">{s.network}</span>
            <span className="chip border-white/10 bg-white/[0.03]">LP locked forever</span>
          </div>
        </Link>
      ))}
    </>
  );
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-1.5">
      <div className="font-mono text-xs font-bold tabular-nums">{value}</div>
      <div className="text-[9px] uppercase tracking-wide text-mut">{label}</div>
    </div>
  );
}

/** Home: one compact row naming the other launchpad chains (Starknet → STARKPad). */
export function StarknetHomeStrip() {
  const listed = useListed();
  if (!listed.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px] text-mut">
      <span>Also launching on</span>
      {listed.map((s) => (
        <Link key={s.key} href={s.launchHref} className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] py-0.5 pl-0.5 pr-2.5 font-semibold text-fg transition hover:border-white/25">
          <ChainLogo chainKey={s.key} color={s.color} size={12} /> {s.label} <span style={{ color: s.color }}>· {s.product}</span>
        </Link>
      ))}
    </div>
  );
}

/** /dev Pro launch: the Starknet tab. STARKPad's launch studio holds every Starknet setting. */
export function StarknetProTab() {
  const s = useListed()[0];
  if (!s) return <div className="glass p-4 text-sm text-mut">Starknet launches are not available right now.</div>;
  return (
    <div className="glass flex flex-col gap-4 p-5 sm:flex-row sm:items-center">
      <ChainLogo chainKey={s.key} color={s.color} size={40} />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-2 font-semibold">{s.label} <Badge s={s} /></div>
        <p className="text-sm text-mut">
          Starknet launches run on {s.product}: one transaction, liquidity locked forever. <LearnMore to="starknet" />
        </p>
      </div>
      <Link href={s.launchHref} className="btn-primary min-h-[44px] shrink-0 px-5 text-[13px]">
        Open {s.product} <ArrowRight size={14} />
      </Link>
    </div>
  );
}

/** Terminal landing: STARKPad's newest launches as one-click examples. */
export function StarknetTerminalExamples() {
  // Arc-only site (lib/arcOnly.ts): no STARKPad examples, so no summary request (~0.8-1.6 s on every /terminal load).
  const list = useStarknetSummary(!ARC_ONLY)?.newest ?? [];
  const listed = useListed();
  if (ARC_ONLY || !listed.length || !list.length) return null;
  return (
    <div className="mt-4">
      <div className="label mb-2">Launched on STARKPad (Starknet)</div>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {list.slice(0, 4).map((t) => (
          <Link key={t.token} prefetch={false} href={starknetTokenHref(t.token)} className="tile flex items-center gap-2.5 transition hover:border-acc/40">
            <ChainLogo chainKey="starknet" color={listed[0].color} size={14} />
            <span className="truncate text-sm font-semibold">{t.name}</span>
            <span className="ml-auto font-mono text-[11px] text-mut">${t.symbol}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

/** Portfolio: Starknet holdings live in STARKPad's portfolio (its own wallet). */
export function StarknetPortfolioCard() {
  const s = useListed()[0];
  if (!s) return null;
  return (
    <Link href={s.portfolioHref} className="glass mt-6 flex items-center gap-3 p-4 transition hover:border-white/20">
      <ChainLogo chainKey={s.key} color={s.color} size={30} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 font-display font-semibold">{s.label} portfolio <Badge s={s} /></div>
        <div className="truncate text-xs text-mut">Your Starknet tokens, launches, rewards and locks, with a Starknet wallet.</div>
      </div>
      <ArrowRight size={16} className="shrink-0" style={{ color: s.color }} />
    </Link>
  );
}
