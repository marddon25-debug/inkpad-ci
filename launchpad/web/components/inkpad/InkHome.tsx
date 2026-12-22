"use client";
// INK Launcher's home (owner 2026-12-21: "make the ui and ux like qubyt.fun/home, learn from it"). The same editorial
// order a landing of that kind uses, drawn in INK Launcher's own colours and mark: a hero with the pad's terms, a
// trending carousel, the full board, a bento of the tools, how a launch works in four steps, the fees worked through. Every figure is read: the pad's terms from its contracts, the tokens from the app's own Ink feed. Owner rule
// for a new pad: no platform-wide totals (launch counts, summed volume), so the hero tiles are the pad's terms.
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { Avatar, Skeleton } from "@/components/ui";
import { ArrowLeft, ArrowRight, Bolt, Coins, Globe, Layers, Rocket, Trending, Users, Wallet, Wrench } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import { fmtBps, fmtCompact, fmtUsdCompact } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import { v2DexName } from "@/lib/chains";
import { inkPoolFeeText, inkPoolVenue } from "@/lib/inkpad/venue";
import { formatWei } from "@/lib/curveCustom";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import { inkChangePct, inkSort } from "@/lib/inkpad/board";
import { inkApi, inkChain } from "./inkChain";
import { useInkPadFacts } from "./useInkPad";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { InkChange, InkSpark } from "./inkBits";
import { InkDiscover } from "./InkDiscover";

/** The Bundler's fee on Ink (owner 2026-12-21: "bundler charges 1%"), the same figure its desk charges. */
const BUNDLE_FEE_TEXT = "1%";
/** The launch form's default opening market cap (owner 2026-12-21: "5k and could be flexible"). */
const OPEN_CAP_TEXT = "$5K";
const AIRDROP_ON = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());

const capOf = (t: TokenSummary) => readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol });
const changeOf = (t: TokenSummary) => { const c = (t.stats as { changePct?: number | null } | null | undefined)?.changePct; return typeof c === "number" ? c : inkChangePct(t.spark); };

/** One feed for the home's carousel (the board below reads the same keys, so it is one request each, not two). */
function useInkTokens(): TokenSummary[] | null {
  const cfg = inkChain();
  const { data } = usePoll<{ tokens: TokenSummary[] }>(cfg ? inkApi.tokens() : null, { every: 15_000, persist: true });
  const board = usePoll<{ stats: Record<string, { volume24hUsd: number | null; holders: number | null; createdAt: number | null; changePct: number | null }> }>(cfg ? withBase("/api/ink-board") : null, { every: 20_000, persist: true });
  return useMemo(() => {
    const list = data?.tokens ?? null;
    const st = board.data?.stats;
    if (!list || !st) return list;
    return list.map((t) => { const x = st[t.address.toLowerCase()]; return x ? ({ ...t, stats: { ...(t.stats ?? {}), ...x } as unknown as TokenSummary["stats"] } as TokenSummary) : t; });
  }, [data?.tokens, board.data?.stats]);
}

/** A section's numbered eyebrow and title, "(01) Everything on INK Launcher". */
function SectionHead({ n, eyebrow, children, sub, right }: { n: string; eyebrow: string; children: React.ReactNode; sub?: string; right?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0 max-w-2xl">
        <p className="ink-kicker"><span className="ink-kicker-n">({n})</span>{eyebrow}</p>
        <h2 className="ink-h2 mt-3">{children}</h2>
        {sub ? <p className="mt-3 max-w-xl text-[14.5px] leading-7 text-mut">{sub}</p> : null}
      </div>
      {right}
    </div>
  );
}

/** The hero's art: INK Launcher's mark, drawn large in glass, with its own light. Decoration only. */
function HeroMark() {
  return (
    <div aria-hidden className="ink-hero-art relative mx-auto aspect-square w-full max-w-[420px]">
      <span className="ink-hero-halo" />
      <svg viewBox="0 0 64 64" className="ink-hero-mark relative h-full w-full">
        <defs>
          <radialGradient id="ihm-disc" cx="35%" cy="28%" r="80%">
            <stop offset="0" stopColor="#9b6bff" />
            <stop offset="0.55" stopColor="#7132f5" />
            <stop offset="1" stopColor="#3b148f" />
          </radialGradient>
          <linearGradient id="ihm-col" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset="1" stopColor="#d8c8ff" />
          </linearGradient>
          <linearGradient id="ihm-rim" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#e6dcff" stopOpacity="0.9" />
            <stop offset="1" stopColor="#7132f5" stopOpacity="0" />
          </linearGradient>
          <clipPath id="ihm-clip"><circle cx="32" cy="32" r="32" /></clipPath>
        </defs>
        <circle cx="32" cy="32" r="32" fill="url(#ihm-disc)" />
        <circle cx="32" cy="32" r="31.6" fill="none" stroke="url(#ihm-rim)" strokeWidth="0.5" />
        <g clipPath="url(#ihm-clip)">
          <path d="M14.5 58.79V36A5 5 0 0 1 24.5 36V63.11A32 32 0 0 1 14.5 58.79ZM27 63.61V17A5 5 0 0 1 37 17V63.61A32 32 0 0 1 27 63.61ZM39.5 63.11V27.5A5 5 0 0 1 49.5 27.5V58.79A32 32 0 0 1 39.5 63.11Z" fill="url(#ihm-col)" />
        </g>
        <ellipse cx="22" cy="14" rx="13" ry="6" fill="#fff" opacity="0.10" transform="rotate(-24 22 14)" />
      </svg>
    </div>
  );
}

function Hero() {
  const cfg = inkChain();
  const { facts } = useInkPadFacts();
  const venue = cfg ? inkPoolVenue(facts.v4Venue, v2DexName(cfg)) : "the pool";
  const tiles: { k: string; v: string; title: string }[] = [
    { k: "Trades on", v: facts.v4Venue === null ? "-" : venue, title: "Each token opens its own pool here" },
    { k: "Pool fee", v: facts.v4Venue === true ? inkPoolFeeText(facts.poolFeePpm) : "-", title: "The pool's own fee. Read from the pool venue contract" },
    { k: "Platform fee", v: fmtBps(facts.tokenFeeBps), title: "On every trade. Taken by the pad's contract on the pool. Read from the pad contract" },
    { k: "Launch fee", v: facts.creationFee === null ? "-" : facts.creationFee === 0n ? "None" : `${formatWei(facts.creationFee)} ETH`, title: "Read from the pad contract" },
  ];
  return (
    <section className="ink-hero relative isolate grid items-center gap-10 pb-4 pt-4 sm:pt-10 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] lg:gap-6 lg:pb-10">
      <div className="min-w-0">
        <p className="ink-eyebrow self-start text-[11.5px] font-medium">Launchpad · Terminal · Bundler · Bridge</p>
        <h1 className="ink-h1 mt-5 sm:mt-6">Launch, trade<br />and earn on <em className="ink-serif">{INKPAD.chainLabel}.</em></h1>
        <div className="mt-8 flex flex-wrap items-center gap-3">
          <Link href="/ink/launch" prefetch={false} className="btn-primary ink-cta min-h-[50px] px-6 text-[15px] font-semibold"><Rocket size={16} /> Launch a token <ArrowRight size={15} /></Link>
          <Link href="/ink/terminal" prefetch={false} className="btn-ghost min-h-[50px] px-6 text-[15px] font-semibold">Open the terminal</Link>
        </div>
        <div className="mt-8 grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-ink-terms>
          {tiles.map((t) => (
            <div key={t.k} className="ink-tile min-w-0 rounded-2xl px-3.5 py-3" title={t.title}>
              <div className="ink-tile-k truncate">{t.k}</div>
              <div className="num mt-1.5 truncate font-display text-[17px] font-bold leading-tight tracking-tight text-fg sm:text-[18px]">{t.v}</div>
            </div>
          ))}
        </div>
        <ul className="mt-5 flex flex-wrap gap-x-5 gap-y-2 text-[12.5px] text-mut">
          <li className="flex items-center gap-1.5"><Bolt size={13} className="text-acc" /> Trades from the first block</li>
          <li className="flex items-center gap-1.5"><Coins size={13} className="text-acc" /> Every launch has a logo and a link</li>
          <li className="flex items-center gap-1.5"><Wallet size={13} className="text-acc" /> Your keys stay in your wallet</li>
        </ul>
      </div>
      <div className="order-first lg:order-none"><div className="mx-auto w-[58%] max-w-[420px] sm:w-[44%] lg:w-full"><HeroMark /></div></div>
    </section>
  );
}

/** The scrolling price line under the header: every token with its logo and market cap. Pauses on hover; still for a
 *  reader who asked for less motion (it then scrolls by hand). */
export function InkTicker() {
  const tokens = useInkTokens();
  const list = useMemo(() => (tokens ? inkSort(tokens, "volume").slice(0, 24) : null), [tokens]);
  if (!list || list.length === 0) return null;
  const row = (dup: boolean) => list.map((t) => {
    const href = inkTokenHref(t.address);
    if (!href) return null;
    return (
      <Link key={`${dup ? "b" : "a"}${t.address}`} href={href} prefetch={false} tabIndex={dup ? -1 : undefined} aria-hidden={dup || undefined}
        className="flex shrink-0 items-center gap-2 px-3.5 text-[12.5px] leading-none hover:text-fg">
        <Avatar address={t.address} symbol={t.symbol} logo={t.logo} size={18} />
        <span className="font-semibold text-fg/90"><bdi dir="ltr">{t.symbol || "-"}</bdi></span>
        <span className="num text-mut">{capOf(t).text}</span>
      </Link>
    );
  });
  return (
    <div className="ink-ticker mx-auto max-w-7xl px-3 sm:px-4" data-ink-ticker>
      <div className="ink-ticker-band relative overflow-hidden rounded-xl py-2.5">
        <div className={clsx("ink-ticker-track flex w-max", list.length > 3 && "ink-ticker-run")}>
          {row(false)}{list.length > 3 ? row(true) : null}
        </div>
      </div>
    </div>
  );
}

function TrendCard({ t }: { t: TokenSummary }) {
  const href = inkTokenHref(t.address);
  if (!href) return null;
  const cap = capOf(t);
  return (
    <Link href={href} prefetch={false} className="ink-card ink-trend-card flex w-[78vw] max-w-[300px] shrink-0 snap-start flex-col rounded-[20px] p-4 sm:w-[260px]">
      <span className="flex min-w-0 items-center gap-3">
        <Avatar address={t.address} symbol={t.symbol} logo={t.logo} size={40} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold leading-tight text-fg"><bdi dir="ltr">${t.symbol || "-"}</bdi></span>
          <span className="mt-0.5 block truncate text-[12px] text-mut">{t.name || "-"}</span>
        </span>
        <InkChange pct={changeOf(t)} />
      </span>
      <InkSpark pts={t.spark} className="mt-4 h-12" />
      <span className="mt-3 flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-mut">Market cap</span>
        <span className="num font-display text-[18px] font-bold tracking-tight text-fg" title={cap.title}>{cap.text}</span>
      </span>
      <span className="num mt-2.5 flex items-center justify-between gap-2 border-t border-white/[0.07] pt-2.5 text-[11.5px] text-mut">
        <span>Vol 24h <span className="font-semibold text-fg/90">{t.stats && typeof t.stats.volume24hUsd === "number" ? fmtUsdCompact(t.stats.volume24hUsd) : "-"}</span></span>
        <span>Holders <span className="font-semibold text-fg/90">{t.stats && typeof t.stats.holders === "number" ? fmtCompact(t.stats.holders) : "-"}</span></span>
      </span>
    </Link>
  );
}

function TrendingRow() {
  const tokens = useInkTokens();
  const top = useMemo(() => (tokens ? inkSort(tokens, "volume").slice(0, 10) : null), [tokens]);
  const ref = useRef<HTMLDivElement>(null);
  const go = (d: number) => ref.current?.scrollBy({ left: d * Math.min(ref.current.clientWidth * 0.8, 560), behavior: "smooth" });
  if (top && top.length === 0) return null;
  return (
    <section className="space-y-5" aria-labelledby="ink-trend-h">
      <div className="flex items-center justify-between gap-3">
        <h2 id="ink-trend-h" className="ink-h3">Trending on <em className="ink-serif">{INKPAD.chainLabel}</em></h2>
        <div className="flex items-center gap-2">
          <a href="#markets" className="hidden text-[13px] font-medium text-acc hover:text-fg sm:inline">View all tokens <ArrowRight size={13} className="inline" /></a>
          <button type="button" aria-label="Previous" onClick={() => go(-1)} className="ink-round-btn"><ArrowLeft size={15} /></button>
          <button type="button" aria-label="Next" onClick={() => go(1)} className="ink-round-btn"><ArrowRight size={15} /></button>
        </div>
      </div>
      <div ref={ref} className="-mx-3 flex snap-x snap-mandatory gap-3.5 overflow-x-auto px-3 pb-2 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden" data-ink-trend-row>
        {top ? top.map((t) => <TrendCard key={t.address} t={t} />) : Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[213px] w-[78vw] max-w-[300px] shrink-0 rounded-[20px] sm:w-[260px]" />)}
      </div>
    </section>
  );
}

function Chip({ children, on }: { children: React.ReactNode; on?: boolean }) {
  return <span className={clsx("ink-chip inline-flex items-center rounded-full px-3 py-1 text-[12px] font-medium", on && "ink-chip-on")}>{children}</span>;
}

function Tile({ href, icon, title, children, chips, cta = "Open", className, tone = "acc" }: { href: string; icon: React.ReactNode; title: string; children: React.ReactNode; chips?: string[]; cta?: string; className?: string; tone?: "acc" | "up" | "warm" | "sky" }) {
  return (
    <Link href={href} prefetch={false} className={clsx("ink-card ink-bento group flex min-w-0 flex-col rounded-[22px] p-5 sm:p-6", className)} data-ink-bento={title}>
      <span className="flex items-center gap-3">
        <span className={clsx("ink-bento-ico grid h-10 w-10 shrink-0 place-items-center rounded-xl", `ink-ico-${tone}`)}>{icon}</span>
        <span className="font-display text-[19px] font-bold tracking-tight text-fg">{title}</span>
      </span>
      <span className="mt-3 block text-[13.5px] leading-6 text-mut">{children}</span>
      {chips?.length ? <span className="mt-4 flex flex-wrap gap-1.5">{chips.map((c) => <Chip key={c}>{c}</Chip>)}</span> : null}
      <span className="mt-auto pt-5 text-[13px] font-semibold text-acc group-hover:text-fg">{cta} <ArrowRight size={13} className="inline transition-transform group-hover:translate-x-0.5" /></span>
    </Link>
  );
}

function Bento() {
  const cfg = inkChain();
  const { facts } = useInkPadFacts();
  const venue = cfg ? inkPoolVenue(facts.v4Venue, v2DexName(cfg)) : "the pool";
  return (
    <section className="space-y-8" aria-labelledby="ink-bento-h">
      <SectionHead n="02" eyebrow={`Everything on ${INKPAD.name}`}>
        <span id="ink-bento-h">One home for <em className="ink-serif">{INKPAD.chainLabel} tokens.</em></span>
      </SectionHead>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Link href="/ink/launch" prefetch={false} className="ink-card ink-bento ink-bento-lead group flex min-w-0 flex-col rounded-[22px] p-5 sm:col-span-2 sm:p-7 lg:row-span-2" data-ink-bento="Launch a token">
          <span className="flex items-center gap-3">
            <span className="ink-bento-ico ink-ico-acc grid h-11 w-11 shrink-0 place-items-center rounded-xl"><Rocket size={18} /></span>
            <span className="font-display text-[22px] font-bold tracking-tight text-fg">Launch a token</span>
          </span>
          <span className="mt-4 block max-w-md text-[14px] leading-7 text-mut">Your token and its own pool in one transaction, with your first buy in it.</span>
          <span className="mt-6 block text-[10.5px] font-semibold uppercase tracking-[0.14em] text-mut/80">Trades on</span>
          <span className="mt-2 flex flex-wrap gap-1.5"><Chip on>{facts.v4Venue === null ? "-" : venue}</Chip></span>
          <span className="mt-4 block text-[10.5px] font-semibold uppercase tracking-[0.14em] text-mut/80">Paired with</span>
          <span className="mt-2 flex flex-wrap gap-1.5"><Chip>ETH</Chip></span>
          <span className="mt-6 grid grid-cols-2 gap-4 border-t border-white/[0.07] pt-5">
            <span><span className="block text-[10.5px] font-semibold uppercase tracking-[0.14em] text-mut/80">Opens at</span><span className="num mt-1 block font-display text-[22px] font-bold text-fg">{OPEN_CAP_TEXT}</span><span className="text-[11.5px] text-mut">market cap, yours to change</span></span>
            <span><span className="block text-[10.5px] font-semibold uppercase tracking-[0.14em] text-mut/80">Supply</span><span className="num mt-1 block font-display text-[22px] font-bold text-fg">1B</span><span className="text-[11.5px] text-mut">fixed, 18 decimals</span></span>
          </span>
          <span className="mt-auto pt-6 text-[13px] font-semibold text-acc group-hover:text-fg">Launch a token <ArrowRight size={13} className="inline transition-transform group-hover:translate-x-0.5" /></span>
        </Link>
        <Tile href="/ink/terminal" icon={<Trending size={18} />} title="Terminal" chips={["Chart", "Buy and sell", "Live trades"]} className="sm:col-span-2">
          A full trading screen for every {INKPAD.chainLabel} token: candles, the trade box and every landed trade, side by side.
        </Tile>
        <Tile href="/ink/bundle" icon={<Layers size={18} />} title="Bundler" tone="up" cta="Open the Bundler">
          Fund many wallets and buy or sell from all of them at once. {BUNDLE_FEE_TEXT} on buys and sells.
        </Tile>
        <Tile href="/ink/bridge" icon={<Globe size={18} />} title="Bridge" tone="sky">
          Bring ETH to {INKPAD.chainLabel} from other chains, on fast routes only.
        </Tile>
        <Tile href="/ink/portfolio" icon={<Wallet size={18} />} title="Portfolio" tone="warm">
          Every {INKPAD.chainLabel} token you hold, with its value and your trades.
        </Tile>
        {AIRDROP_ON ? (
          <Tile href="/ink/airdrop" icon={<Users size={18} />} title="Multisender" tone="up">
            Send a token or ETH to a list of wallets in one go.
          </Tile>
        ) : null}
        <Tile href="/ink/tools" icon={<Wrench size={18} />} title="Tools" chips={["Bundler", "Bridge", ...(AIRDROP_ON ? ["Multisender"] : []), "Portfolio", "Docs"]} cta="Open Tools" className={AIRDROP_ON ? "sm:col-span-2" : "lg:col-span-3"}>
          Everything a team needs around its token, in one place.
        </Tile>
      </div>
    </section>
  );
}

const STEPS = [
  { k: "Create", t: "Mint your token", d: "Name, ticker, logo and a link. One transaction deploys a fixed 1B supply token and opens its own pool.", tag: ["1,000,000,000 supply", "TOKEN / ETH pool"] },
  { k: "Trade", t: "Live from the first block", d: "The pool opens in the launch transaction. Your own first buy can ride in the same transaction, before anyone else.", tag: ["First buy in the same tx", "ETH in, ETH out"] },
  { k: "Bundle", t: "Many wallets, one click", d: "Fund your wallets from one, then buy or sell from all of them at once in the Bundler. Each wallet is its own trader.", tag: ["Up to 300 wallets", `${BUNDLE_FEE_TEXT} fee`] },
  { k: "Earn", t: "Every trade pays the creator", d: "The creator tax you set at launch is paid on every buy and sell of your token, for as long as it trades.", tag: ["Creator tax", "Paid on every trade"] },
] as const;
const STEP_MS = 5200;

function StepArt({ i }: { i: number }) {
  const s = STEPS[i];
  return (
    <div className="ink-card relative flex min-h-[300px] flex-col overflow-hidden rounded-[22px] p-5 sm:min-h-[380px]" aria-hidden>
      <span className="num text-[10.5px] font-semibold uppercase tracking-[0.16em] text-mut/80">0{i + 1} / 04 · {s.k}</span>
      <svg viewBox="0 0 400 260" className="mx-auto mt-2 w-full max-w-[460px] flex-1">
        <defs>
          <linearGradient id="isa-top" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#7132f5" stopOpacity="0.32" /><stop offset="1" stopColor="#ae86ff" stopOpacity="0.08" /></linearGradient>
          <linearGradient id="isa-edge" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#7132f5" /><stop offset="1" stopColor="#ae86ff" /></linearGradient>
          <linearGradient id="isa-beam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#ae86ff" stopOpacity="0" /><stop offset="1" stopColor="#ae86ff" stopOpacity="0.45" /></linearGradient>
        </defs>
        <path d="M200 110 L350 175 L200 240 L50 175 Z" fill="url(#isa-top)" stroke="url(#isa-edge)" strokeWidth="1.2" />
        <path d="M50 175 L50 188 L200 253 L350 188 L350 175 L200 240 Z" fill="#7132f5" opacity="0.18" />
        {Array.from({ length: 5 }, (_, k) => <path key={`a${k}`} d={`M${80 + k * 30} ${162 - k * 13} L${230 + k * 30} ${227 - k * 13}`} stroke="#ae86ff" strokeOpacity="0.12" />)}
        {Array.from({ length: 5 }, (_, k) => <path key={`b${k}`} d={`M${320 - k * 30} ${162 - k * 13} L${170 - k * 30} ${227 - k * 13}`} stroke="#ae86ff" strokeOpacity="0.12" />)}
        {i === 0 ? (
          <g className="ink-art-in">
            <rect x="180" y="40" width="40" height="135" fill="url(#isa-beam)" />
            <ellipse cx="200" cy="175" rx="46" ry="20" fill="none" stroke="#ae86ff" strokeWidth="2" />
            <circle cx="200" cy="72" r="20" fill="#7132f5" stroke="#d9c8ff" strokeWidth="1.5" />
            <path d="M192 80V71a2.5 2.5 0 0 1 5 0v9M198.5 80V64a2.5 2.5 0 0 1 5 0v16M205 80V68a2.5 2.5 0 0 1 5 0v12" fill="#fff" />
          </g>
        ) : i === 1 ? (
          <g className="ink-art-in">
            {[0, 1, 2, 3, 4, 5, 6].map((k) => { const up = [1, 1, 0, 1, 1, 0, 1][k]; const h = [22, 34, 18, 40, 52, 26, 66][k]; const x = 128 + k * 22; const base = 176 - k * 6; return (
              <g key={k}><line x1={x + 6} x2={x + 6} y1={base - h - 8} y2={base + 4} stroke={up ? "#3da667" : "#ec6d6d"} strokeOpacity="0.7" /><rect x={x} y={base - h} width="12" height={h} rx="2" fill={up ? "#3da667" : "#ec6d6d"} opacity="0.85" /></g>
            ); })}
          </g>
        ) : i === 2 ? (
          <g className="ink-art-in">
            {Array.from({ length: 9 }, (_, k) => { const a = (k / 9) * Math.PI * 2; const x = 200 + Math.cos(a) * 110; const y = 165 + Math.sin(a) * 46; return (
              <g key={k}><line x1={x} y1={y} x2="200" y2="165" stroke="#ae86ff" strokeOpacity="0.35" strokeDasharray="3 4" /><circle cx={x} cy={y} r="7" fill="#1b1430" stroke="#ae86ff" /></g>
            ); })}
            <circle cx="200" cy="165" r="16" fill="#7132f5" stroke="#d9c8ff" />
          </g>
        ) : (
          <g className="ink-art-in">
            {[{ w: 120, c: "#7132f5" }, { w: 70, c: "#ae86ff" }, { w: 40, c: "#3da667" }].map((b, k) => (
              <rect key={k} x={140} y={70 + k * 34} width={b.w} height="18" rx="9" fill={b.c} opacity="0.9" />
            ))}
            <circle cx="200" cy="190" r="14" fill="#3da667" opacity="0.85" />
          </g>
        )}
      </svg>
      <div className="pointer-events-none absolute inset-x-5 top-12 flex flex-wrap justify-end gap-2">
        {s.tag.map((x) => <span key={x} className="ink-chip ink-chip-on num rounded-full px-2.5 py-1 text-[11px]">{x}</span>)}
      </div>
    </div>
  );
}

function Steps() {
  const [i, setI] = useState(0);
  const [run, setRun] = useState(true);
  const [t0, setT0] = useState(0);
  // auto-play, off for a reader who asked for less motion
  useEffect(() => {
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) setRun(false);
  }, []);
  useEffect(() => {
    if (!run) return;
    setT0(Date.now());
    const id = setTimeout(() => setI((n) => (n + 1) % STEPS.length), STEP_MS);
    return () => clearTimeout(id);
  }, [i, run]);
  return (
    <section className="space-y-8" aria-labelledby="ink-steps-h">
      <SectionHead n="03" eyebrow="How a launch works">
        <span id="ink-steps-h">From idea to market in <em className="ink-serif">one transaction.</em></span>
      </SectionHead>
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        <ol className="relative space-y-1.5" data-ink-steps>
          {STEPS.map((s, k) => (
            <li key={s.k}>
              <button type="button" onClick={() => { setI(k); setRun(false); }} aria-current={i === k ? "step" : undefined}
                className={clsx("ink-step flex w-full gap-4 rounded-2xl px-4 py-3.5 text-left transition-colors", i === k && "ink-step-on")}>
                <span className={clsx("num mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full border text-[11px]", i === k ? "border-acc2 text-fg" : "border-white/15 text-mut")}>{k + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[10.5px] font-semibold uppercase tracking-[0.16em] text-acc">{s.k}</span>
                  <span className={clsx("mt-1 block font-display text-[18px] font-bold tracking-tight sm:text-[20px]", i === k ? "text-fg" : "text-fg/55")}>{s.t}</span>
                  {i === k ? (
                    <>
                      <span className="mt-2 block text-[13.5px] leading-6 text-mut">{s.d}</span>
                      <span className="mt-3 block h-[3px] overflow-hidden rounded-full bg-white/[0.07]">
                        <span key={`${i}-${t0}-${run}`} className={clsx("block h-full rounded-full bg-gradient-to-r from-acc to-acc2", run ? "ink-step-bar" : "w-full")} style={run ? { animationDuration: `${STEP_MS}ms` } : undefined} />
                      </span>
                    </>
                  ) : null}
                </span>
              </button>
            </li>
          ))}
          <li className="pl-4 pt-2">
            <button type="button" onClick={() => setRun((r) => !r)} className="ink-chip rounded-full px-3 py-1 text-[11.5px] text-mut hover:text-fg">{run ? "Pause" : "Play"} · auto-play</button>
          </li>
        </ol>
        <StepArt i={i} />
      </div>
    </section>
  );
}

const SIZES = [0.1, 1, 10] as const;

function Fees() {
  const { facts } = useInkPadFacts();
  const [size, setSize] = useState<number>(1);
  const capBps = facts.taxCapBps ?? 500;
  const taxes = [0, 100, 200, 300, 500].filter((b) => b <= capBps);
  const [tax, setTax] = useState(200);
  const taxBps = taxes.includes(tax) ? tax : taxes[taxes.length - 1] ?? 0;
  const pf = facts.tokenFeeBps;
  // the fee a trade made on this site also pays, through its fee router (the trade box shows the same figure)
  const site = useAppFeeBps().bps;
  const share = facts.creatorTaxPlatformBps;
  const pool = facts.v4Venue === true ? facts.poolFeePpm : null;
  const eth = (bps: number) => `${(size * bps / 10_000).toLocaleString("en-US", { maximumFractionDigits: 5 })} ETH`;
  const creatorBps = share === null ? null : taxBps * (10_000 - share) / 10_000;
  const platTaxBps = share === null ? null : taxBps * share / 10_000;
  const lines: { c: string; k: string; v: string }[] = [
    { c: "#7132f5", k: "Platform fee", v: pf === null ? "-" : eth(pf) },
    { c: "#3da667", k: "Creator tax, to the creator", v: creatorBps === null ? "-" : eth(creatorBps) },
    { c: "#ae86ff", k: "Creator tax, platform share", v: platTaxBps === null ? "-" : eth(platTaxBps) },
    { c: "#8a61ff", k: "Pool fee", v: pool === null ? "-" : eth(pool / 100) },
    { c: "#f6f4ff", k: "Site fee, on trades made here", v: eth(site) },
  ];
  const total = pf === null || pool === null ? null : pf + taxBps + pool / 100 + site;
  return (
    <section className="space-y-8" aria-labelledby="ink-fees-h">
      <SectionHead n="04" eyebrow="Fees, in the open">
        <span id="ink-fees-h">Know every fee <em className="ink-serif">before you trade.</em></span>
      </SectionHead>
      <div className="ink-card grid grid-cols-1 gap-6 rounded-[24px] p-5 sm:p-7 lg:grid-cols-2" data-ink-fees>
        <div className="space-y-6">
          <div>
            <p className="text-[10.5px] font-semibold uppercase tracking-[0.16em] text-mut/80">1 · Trade size</p>
            <div className="seg mt-2.5 grid grid-cols-3 gap-1 rounded-xl p-1">
              {SIZES.map((s) => <button key={s} type="button" aria-pressed={size === s} onClick={() => setSize(s)} className={clsx("num min-h-[40px] rounded-lg text-[13.5px] font-semibold transition-colors", size === s ? "bg-white/[0.1] text-fg" : "text-mut hover:text-fg")}>{s} ETH</button>)}
            </div>
          </div>
          <div>
            <p className="text-[10.5px] font-semibold uppercase tracking-[0.16em] text-mut/80">2 · Creator tax, set at launch</p>
            <div className="seg mt-2.5 grid gap-1 rounded-xl p-1" style={{ gridTemplateColumns: `repeat(${Math.max(1, taxes.length)}, minmax(0, 1fr))` }}>
              {taxes.map((b) => <button key={b} type="button" aria-pressed={taxBps === b} onClick={() => setTax(b)} className={clsx("num min-h-[40px] rounded-lg text-[13.5px] font-semibold transition-colors", taxBps === b ? "bg-white/[0.1] text-fg" : "text-mut hover:text-fg")}>{fmtBps(b)}</button>)}
            </div>
            <p className="mt-2 text-[11.5px] text-mut">At most {fmtBps(facts.taxCapBps)}, read from the pad contract.</p>
          </div>
          <ul className="space-y-1.5 text-[12.5px] text-mut">
            <li>At launch, {fmtBps(facts.platformSupplyBps)} of the supply goes to the platform.</li>
            <li>The Bundler adds {BUNDLE_FEE_TEXT} on its buys and sells.</li>
          </ul>
        </div>
        <div className="rounded-2xl border border-white/[0.07] bg-black/20 p-5">
          <p className="text-[10.5px] font-semibold uppercase tracking-[0.16em] text-mut/80">Worked example</p>
          <p className="mt-3 text-[14px] text-fg/90">A <span className="num font-semibold text-fg">{size} ETH</span> trade with a <span className="num font-semibold text-fg">{fmtBps(taxBps)}</span> creator tax:</p>
          <div className="mt-4 flex h-2.5 overflow-hidden rounded-full bg-white/[0.06]" aria-hidden>
            {total !== null && total > 0 && [
              { b: pf ?? 0, c: "#7132f5" }, { b: creatorBps ?? 0, c: "#3da667" }, { b: platTaxBps ?? 0, c: "#ae86ff" }, { b: (pool ?? 0) / 100, c: "#8a61ff" }, { b: site, c: "#f6f4ff" },
            ].map((x, k) => (x.b > 0 ? <span key={k} style={{ width: `${(x.b / total) * 100}%`, background: x.c }} /> : null))}
          </div>
          <ul className="mt-4 space-y-2.5">
            {lines.map((l) => (
              <li key={l.k} className="flex items-center justify-between gap-3 text-[13px]">
                <span className="flex items-center gap-2 text-mut"><span className="h-2 w-2 rounded-full" style={{ background: l.c }} />{l.k}</span>
                <span className="num font-semibold text-fg">{l.v}</span>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex items-center justify-between border-t border-white/[0.07] pt-3 text-[13.5px]">
            <span className="text-mut">Total fee</span>
            <span className="num font-bold text-fg">{total === null ? "-" : `${eth(total)} (${fmtBps(Math.round(total))})`}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

/** The home: the hero, Trending, the full board, then the tools, how a launch works and the fees. */
export function InkHome() {
  return (
    <div className="ink-home space-y-14 sm:space-y-24" data-ink-discover>
      <Hero />
      <TrendingRow />
      <section id="markets" className="scroll-mt-28 space-y-6 sm:space-y-8" aria-labelledby="ink-markets-h">
        <SectionHead n="01" eyebrow="Markets">
          <span id="ink-markets-h">Every token on <em className="ink-serif">{INKPAD.name}.</em></span>
        </SectionHead>
        <InkDiscover />
      </section>
      <Bento />
      <Steps />
      <Fees />
    </div>
  );
}
