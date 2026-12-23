"use client";
// INK Launcher's home (owner 2026-12-22: "need something way better than that, parts needs to be moving and cool").
// One idea from top to bottom: ink. The mark stands in a pool the pointer can stir, every token is a coin that turns,
// every tool shows what it does, a launch is told by scrolling, and each fee is a column of ink as tall as what it costs.
// Every figure is read: the pad's terms from its contracts, the tokens from the app's own Ink feed; an unread one is "-".
// Owner rules kept: no platform totals, no explaining sentences, INK's own colours, mark and words.
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Skeleton } from "@/components/ui";
import { ArrowLeft, ArrowRight } from "@/components/icons";
import type { TokenSummary } from "@/components/TokenCard";
import { fmtBps } from "@/lib/format";
import { v2DexName } from "@/lib/chains";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { formatWei } from "@/lib/curveCustom";
import { inkSort } from "@/lib/inkpad/board";
import { inkTaxCap, inkTaxCapText } from "@/lib/inkpad/launch";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import { inkPoolFeeText, inkPoolVenue } from "@/lib/inkpad/venue";
import { InkChange } from "./inkBits";
import { InkBars } from "./InkBrand";
import { inkChain } from "./inkChain";
import { InkDeployer } from "./InkDeployer";
import { InkDiscover } from "./InkDiscover";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { InkScene, InkSea, InkSolid, InkWords } from "./InkStage";
import { InkTile } from "./InkTile";
import { InkLine, InkSpin, capOf, changeOf, holdersOf, useInkTokens, volOf } from "./InkToken";
import { inkLimitsFrom, useInkPadFacts, type InkPadFacts } from "./useInkPad";

/** The Bundler's fee on Ink (owner 2026-12-21: "bundler charges 1%"), the same figure its desk charges. */
const BUNDLE_FEE_TEXT = "1%";
const AIRDROP_ON = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
const calm = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const vars = (v: Record<`--${string}`, string | number>) => v as React.CSSProperties;

/** Icons adrift either side of the mark on a wide screen, each the way into its page. They follow the pointer a little,
 *  the nearer ones more. (A phone has the same pages in its bar and in the tiles below.) */
const ADRIFT: readonly { icon: SolidName; href: string; label: string }[] = [
  { icon: "rocket", href: "/ink/launch", label: "Launch" }, { icon: "chart", href: "/ink/terminal", label: "Terminal" },
  { icon: "bridge", href: "/ink/bridge", label: "Bridge" }, { icon: "wallet", href: "/ink/portfolio", label: "Portfolio" },
];
function Adrift() {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current, on = el?.parentElement;
    if (!el || !on || calm()) return;
    const move = (e: PointerEvent) => { const r = on.getBoundingClientRect(); el.style.setProperty("--px", (((e.clientX - r.left) / r.width) * 2 - 1).toFixed(3)); el.style.setProperty("--py", (((e.clientY - r.top) / r.height) * 2 - 1).toFixed(3)); };
    on.addEventListener("pointermove", move, { passive: true });
    return () => on.removeEventListener("pointermove", move);
  }, []);
  return (
    <div ref={box} className="lq-adrift">
      {ADRIFT.map((a, i) => <Link key={a.href} href={a.href} prefetch={false} style={vars({ "--i": i })} data-wet="0"><span><InkSolid name={a.icon} eager /><b>{a.label}</b></span></Link>)}
    </div>
  );
}

function Hero({ facts }: { facts: InkPadFacts }) {
  const cfg = inkChain();
  const terms = [
    { k: "Trades on", v: facts.v4Venue === null || !cfg ? "-" : inkPoolVenue(facts.v4Venue, v2DexName(cfg)), title: "Each token opens its own pool here" },
    { k: "Pool fee", v: facts.v4Venue === true ? inkPoolFeeText(facts.poolFeePpm) : "-", title: "The pool's own fee. Read from the pool venue contract" },
    { k: "Platform fee", v: fmtBps(facts.tokenFeeBps), title: "On the trades of a token's own pool. Taken by the pad's contract there. Read from the pad contract" },
    { k: "Launch fee", v: facts.creationFee === null ? "-" : facts.creationFee === 0n ? "None" : `${formatWei(facts.creationFee)} ETH`, title: "Read from the pad contract" },
  ];
  return (
    <div className="lq-top">
      <section className="lq-hero" aria-labelledby="ink-h1">
        <InkSea quiet=".lq-hero-in" />
        <Adrift />
        <div className="lq-hero-in">
          <p className="lq-tag">Token launchpad on {INKPAD.chainLabel}</p>
          <InkWords id="ink-h1" lines={["Drop a token", `on ~${INKPAD.chainLabel}.~`]} />
          <div className="lq-cta">
            <Link href="/ink/launch" prefetch={false} className="lq-btn lq-btn-ink">Launch a token <ArrowRight size={18} /></Link>
            <Link href="/ink/terminal" prefetch={false} className="lq-btn lq-btn-glass" data-fill>Open the terminal</Link>
          </div>
        </div>
      </section>
      <div className="lq-terms" data-ink-terms>
        {terms.map((t, i) => <div key={t.k} className="lq-term" style={vars({ "--i": i })} title={t.title}><span>{t.k}</span><b className="lq-num truncate">{t.v}</b></div>)}
      </div>
    </div>
  );
}

function TrendCard({ t, i }: { t: TokenSummary; i: number }) {
  const href = inkTokenHref(t.address);
  if (!href) return null;
  const cap = capOf(t);
  return (
    <div className="lq-ride" style={vars({ "--i": i })}>
      <Link href={href} prefetch={false} className="lq-card lq-trend" data-wet="9">
        <span className="lq-trend-top">
          <InkSpin address={t.address} symbol={t.symbol} logo={t.logo} size={66} i={i} />
          <span className="min-w-0">
            <b className="lq-h3 block truncate pb-0.5"><bdi dir="ltr">${t.symbol || "-"}</bdi></b>
            <span className="lq-soft block truncate text-[14px]">{t.name || "-"}</span>
          </span>
        </span>
        <InkLine pts={t.spark} i={i} id={`t${i}`} className="lq-trend-spark" />
        <span className="lq-trend-cap">
          <span className="min-w-0"><span className="lq-soft block text-[12.5px]">Market cap</span><b key={cap.text} className="lq-num lq-roll block truncate" title={cap.title}>{cap.text}</b></span>
          <InkChange pct={changeOf(t)} title="24 hours" className="lq-change" dash />
        </span>
        <span className="lq-pair"><span>Vol 24h <b className="num">{volOf(t)}</b></span><span>Holders <b className="num">{holdersOf(t)}</b></span></span>
      </Link>
    </div>
  );
}

function Trending() {
  const { tokens, error } = useInkTokens();
  const top = useMemo(() => (tokens ? inkSort(tokens, "volume").slice(0, 10) : null), [tokens]);
  const row = useRef<HTMLDivElement>(null);
  const go = (d: number) => { const el = row.current; el?.scrollBy({ left: d * Math.min(el.clientWidth * 0.8, 652), behavior: calm() ? "auto" : "smooth" }); };
  // the two arrows only when there is more of the row to go to (four cards fit a wide screen whole)
  const [slides, setSlides] = useState(false);
  const n = top?.length ?? -1;
  useEffect(() => {
    const el = row.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const see = () => setSlides(el.scrollWidth - el.clientWidth > 8);
    const ro = new ResizeObserver(see); // (its first call comes by itself, after the layout)
    ro.observe(el);
    return () => ro.disconnect();
  }, [n]);
  if (top ? top.length === 0 : !!error) return null; // (the board below says why)
  return (
    <section className="lq-sec" aria-labelledby="ink-trend-h">
      <div className="lq-head lq-head-row">
        <h2 id="ink-trend-h" className="lq-h2 lq-rise">Making <span className="lq-wet">waves.</span></h2>
        <div className="flex shrink-0 items-center gap-2">
          <a href="#markets" className="lq-more">View all tokens</a>
          {slides ? <><button type="button" aria-label="Previous" onClick={() => go(-1)} className="lq-round"><ArrowLeft size={18} /></button><button type="button" aria-label="Next" onClick={() => go(1)} className="lq-round"><ArrowRight size={18} /></button></> : null}
        </div>
      </div>
      <div ref={row} className="lq-row" data-slides={slides ? "on" : "off"} data-ink-trend-row>
        {top ? top.map((t, i) => <TrendCard key={t.address} t={t} i={i} />) : Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="lq-ride !h-[330px] !rounded-[36px]" />)}
      </div>
    </section>
  );
}

/** What somebody who trades works with (what a launch needs stands above the board: InkDeployer.tsx). */
function Tools() {
  return (
    <section className="lq-sec" aria-labelledby="ink-tools-h" data-ink-trader>
      <div className="lq-head"><h2 id="ink-tools-h" className="lq-h2 lq-rise">Trader <span className="lq-wet">tools.</span></h2></div>
      <div className="lq-well">
        <InkTile data-ink-bento="Terminal" href="/ink/terminal" name="Terminal" icon="chart" face="milk" className="w7 tall" chips={[`Every token on ${INKPAD.chainLabel}`, "Chart", "Buy and sell", "Live trades"]} />
        <InkTile data-ink-bento="Bridge" href="/ink/bridge" name="Bridge" icon="bridge" face="pale" className="w5 tall" chips={[`Into ${INKPAD.chainLabel}`, `Out of ${INKPAD.chainLabel}`, "Every route compared"]} />
        <InkTile data-ink-bento="Portfolio" href="/ink/portfolio" name="Portfolio" icon="wallet" face="lit" className="w6 side" chips={["Your tokens", "Their value"]} />
        <InkTile data-ink-bento="Tools" href="/ink/tools" name="All tools" icon="blocks" className="w6 side" chips={["Bundler", "Bridge", ...(AIRDROP_ON ? ["Multisender"] : []), "Docs"]} />
      </div>
    </section>
  );
}

/** How a launch works, told by scrolling: a drop takes in the name, ticker and logo, lands, comes up as a coin, a market
 *  of columns grows under it, and every trade sends a drop to its maker. A tap on a step goes to it. */
function Story({ facts }: { facts: InkPadFacts }) {
  const acts = [
    { t: "Name it", c: ["Name", "Ticker", "Logo", "A link"] },
    { t: "Sign it", c: ["1,000,000,000 supply", "Opens its own pool", "Your keys stay in your wallet"] },
    { t: "It trades", c: ["From the first block", "Your first buy goes first"] },
    { t: "It pays you", c: ["Creator tax on its pool's trades", `Up to ${inkTaxCapText(facts.taxCapBps, fmtBps)}`] },
  ];
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const at = useRef(0);
  const [on, setOn] = useState(0), [still, setStill] = useState(false);
  useEffect(() => {
    const m = window.matchMedia("(prefers-reduced-motion: reduce)"), see = () => setStill(m.matches);
    see(); m.addEventListener("change", see);
    return () => m.removeEventListener("change", see);
  }, []);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let raf = 0;
    const read = () => {
      raf = 0;
      const r = el.getBoundingClientRect(), v = Math.max(0, Math.min(1, -r.top / Math.max(1, r.height - window.innerHeight)));
      at.current = v;
      list.current?.style.setProperty("--at", v.toFixed(3));
      setOn(Math.min(3, Math.floor(v * 4.0001)));
    };
    const ask = () => { if (!raf) raf = requestAnimationFrame(read); };
    read();
    window.addEventListener("scroll", ask, { passive: true });
    window.addEventListener("resize", ask);
    return () => { cancelAnimationFrame(raf); window.removeEventListener("scroll", ask); window.removeEventListener("resize", ask); };
  }, []);
  const go = (i: number) => {
    const el = box.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    window.scrollTo({ top: window.scrollY + r.top + (r.height - window.innerHeight) * ((i + 0.7) / 4), behavior: "smooth" });
  };
  return (
    <section className="lq-sec" aria-labelledby="ink-story-h">
      <div ref={box} className="lq-story">
        <div className="lq-story-in">
          <div className="lq-story-head"><h2 id="ink-story-h" className="lq-h2">Sign it.<br /><span className="lq-wet">It&apos;s a market.</span></h2></div>
          <InkScene still="story" make={(e) => e.storyScene(() => at.current)}>
            <span className="lq-bead" data-pin="name">Your token</span><span className="lq-bead" data-pin="ticker">$TICKER</span><span className="lq-bead" data-pin="logo">Logo + link</span>
            <span className="lq-bead" data-pin="supply">1,000,000,000 supply</span>
            <InkBars data-pin="coin" size={86} className="text-[#5a1fd6]" />
            <span data-pin="you" className="text-[14px] font-extrabold text-white">Creator</span>
          </InkScene>
          <ol ref={list} className="lq-acts" data-ink-steps>
            {acts.map((a, i) => (
              <li key={a.t} className="lq-act" data-on={on === i ? 1 : 0}>
                {/* (with less motion every step stands open on the page, so its name leads nowhere. With the keyboard the story goes along: a small screen shows only the step it is at) */}
                {still ? <h3 className="lq-h3">{a.t}</h3>
                  : <button type="button" onClick={() => go(i)} onFocus={(e) => { if (on !== i && e.currentTarget.matches(":focus-visible")) go(i); }} aria-current={on === i ? "step" : undefined} className="lq-h3">{a.t}</button>}
                <span className="lq-chips">{a.c.map((c) => <span key={c} className="lq-chip">{c}</span>)}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

const SIZES = [0.1, 1, 10] as const;
/** The five lines a trade made here pays, each with the colour of its column (scenes.ts feeScene). */
const FEE_LINES = [["Platform fee", "#8f5bff"], ["Creator tax, to the creator", "#ffffff"], ["Creator tax, platform share", "#c4a6ff"], ["Pool fee", "#7a45f5"], ["Site fee, on trades made here", "#e6daff"]] as const;

function Fees({ facts }: { facts: InkPadFacts }) {
  const [size, setSize] = useState<number>(1);
  const [tax, setTax] = useState(200);
  const capBps = facts.taxCapBps ?? 500;
  // (a utility token may charge up to its own, higher cap: the last choice)
  const taxes = [...new Set([...[0, 100, 200, 300, 500].filter((b) => b <= capBps), inkTaxCap({ utility: true }, inkLimitsFrom(facts))])];
  const taxBps = taxes.includes(tax) ? tax : taxes[taxes.length - 1] ?? 0;
  const pf = facts.tokenFeeBps, share = facts.creatorTaxPlatformBps, pool = facts.v4Venue === true ? facts.poolFeePpm : null;
  // the fee a trade made on this site also pays, through its fee router (the trade box shows the same figure)
  const site = useAppFeeBps().bps;
  const bps = [pf, share === null ? null : taxBps * (10_000 - share) / 10_000, share === null ? null : taxBps * share / 10_000, pool === null ? null : pool / 100, site];
  const total = pf === null || pool === null ? null : pf + taxBps + pool / 100 + site;
  const eth = (b: number | null) => (b === null ? "-" : `${(size * b / 10_000).toLocaleString("en-US", { maximumFractionDigits: 5 })} ETH`);
  // each column's height: its share of the largest a single line can be
  const parts = useRef<number[]>([]);
  parts.current = bps.map((b) => (b ?? 0) / Math.max(capBps, taxBps, pf ?? 0, 1));
  return (
    <section className="lq-sec" aria-labelledby="ink-fees-h">
      <div className="lq-head"><h2 id="ink-fees-h" className="lq-h2 lq-rise">Every fee,<br /><span className="lq-wet">in writing.</span></h2></div>
      <div className="lq-card lq-fees lq-grow" data-ink-fees>
        <div className="lq-fees-l">
          <div>
            <p className="lq-cap">Trade size</p>
            <div className="lq-pick" style={vars({ "--n": SIZES.length, "--at": SIZES.indexOf(size as (typeof SIZES)[number]) })} role="group" aria-label="Trade size">
              {SIZES.map((s) => <button key={s} type="button" aria-pressed={size === s} onClick={() => setSize(s)}>{s} ETH</button>)}
            </div>
          </div>
          <div>
            <p className="lq-cap">Creator tax, set at launch (up to {inkTaxCapText(facts.taxCapBps, fmtBps)})</p>
            <div className="lq-pick" style={vars({ "--n": Math.max(1, taxes.length), "--at": taxes.indexOf(taxBps) })} role="group" aria-label="Creator tax">
              {taxes.map((b) => <button key={b} type="button" aria-pressed={taxBps === b} onClick={() => setTax(b)}>{fmtBps(b)}</button>)}
            </div>
          </div>
          <div className="lq-total">
            <p className="lq-cap !mb-1.5">Total fee</p>
            <b key={eth(total)} className="lq-num lq-roll">{eth(total)}</b>
            <span className="lq-soft num text-[17px] font-semibold">{total === null ? "-" : `(${fmtBps(Math.round(total))})`}</span>
          </div>
        </div>
        <div className="flex min-w-0 flex-col">
          <InkScene make={(e) => e.feeScene(() => parts.current)}>
            <span className="lq-bars">{FEE_LINES.map(([name, colour], i) => <i key={name} style={vars({ "--c": colour, "--h": parts.current[i].toFixed(3) })} />)}</span>
          </InkScene>
          <dl className="lq-fee-key">
            {FEE_LINES.map(([name, colour], i) => (
              <div key={name} style={vars({ "--c": colour })}><dt>{name}</dt><dd key={eth(bps[i])} className="lq-num lq-roll">{eth(bps[i])}</dd></div>
            ))}
          </dl>
        </div>
        <p className="lq-fees-foot">At launch, {fmtBps(facts.platformSupplyBps)} of the supply goes to the platform. The Bundler adds {BUNDLE_FEE_TEXT} on its buys and sells.</p>
      </div>
    </section>
  );
}

/** The home: the pool, Trending, the deployer's tools, the full board, the trader's tools, how a launch works, the fees, and
 *  one more way in. */
export function InkHome() {
  const { facts } = useInkPadFacts(), cfg = inkChain();
  return (
    <div className="lq-home" data-ink-discover>
      <div className="lq-read" aria-hidden />
      <Hero facts={facts} />
      <Trending />
      <InkDeployer venue={facts.v4Venue === null || !cfg ? "-" : inkPoolVenue(facts.v4Venue, v2DexName(cfg))} />
      <section id="markets" className="lq-sec scroll-mt-4" aria-labelledby="ink-board">
        <InkDiscover title={<h2 id="ink-board" className="lq-h2 lq-rise">Fresh <span className="lq-wet">ink.</span></h2>} />
      </section>
      <Tools />
      <Story facts={facts} />
      <Fees facts={facts} />
      <section className="lq-end" aria-labelledby="ink-end-h">
        <InkScene name="keys" />
        <div className="lq-end-in">
          <h2 id="ink-end-h" className="lq-h2 lq-rise">Make your <span className="lq-wet">mark.</span></h2>
          <Link href="/ink/launch" prefetch={false} className="lq-btn lq-btn-ink">Launch a token <ArrowRight size={18} /></Link>
        </div>
      </section>
    </div>
  );
}
