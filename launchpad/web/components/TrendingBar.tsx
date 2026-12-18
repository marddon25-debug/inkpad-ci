"use client";
// The trending strip under the nav, on every page: every chain ranked together off ONE shared
// server answer (/api/trending/bar, CDN-cached; lib/server/trendBar.ts), so a visitor costs no RPC.
// Ranking = lib/trendScore.ts level + momentum over the chosen window (lib/trendBar.ts).
//
// The row is a native horizontal scroller (swipeable on phones, tabbable by keyboard) that
// drifts slowly on its own; it pauses on hover, touch, focus and while the "why" tip is open,
// and it does not move at all for prefers-reduced-motion. It holds a fixed 36 px height from the
// first paint (skeleton chips while loading), so nothing under it shifts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { warmRoute } from "@/lib/client/warmRoute";
import clsx from "clsx";
import { Avatar } from "./ui";
import { ChainLogo } from "./ChainLogo";
import { Trending } from "./icons";
import { useStarkpadActive } from "./starknet/StarkpadTheme";
import { withBase } from "@/lib/basePath";
import { isElyspadHost } from "@/lib/site";
import { hiddenOnHost } from "@/lib/elysium/brandHidden";
import { usePoll } from "@/lib/client/poll";
import { fmtPct, fmtUsd, fmtUsdCompact } from "@/lib/format";
import { networkOf } from "@/lib/networks";
import type { BarWindow } from "@/lib/trendBar";
import type { BarItem, BarResult } from "@/lib/server/trendBar";

const WINDOWS: BarWindow[] = ["5m", "1h", "24h"];
const PREF = "unipad.trendbar.v1";
const SPEED_PX_S = 28;

function Spark({ pts, up }: { pts: number[]; up: boolean | null }) {
  if (pts.length < 3) return null;
  const lo = Math.min(...pts), hi = Math.max(...pts);
  if (hi <= lo * 1.001) return null; // a flat line reads as a dash, not a trend
  const span = hi - lo;
  const d = pts.map((p, i) => `${i ? "L" : "M"}${((i / (pts.length - 1)) * 32).toFixed(1)},${(12 - ((p - lo) / span) * 10).toFixed(1)}`).join("");
  return (
    <svg width="32" height="14" viewBox="0 0 32 14" aria-hidden className="shrink-0">
      <path d={d} fill="none" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={up === null ? "stroke-mut" : up ? "stroke-up" : "stroke-down"} />
    </svg>
  );
}

function Badge({ children, tone }: { children: React.ReactNode; tone: "acc" | "up" | "mut" }) {
  const cls = { acc: "bg-acc/15 text-acc", up: "bg-up/15 text-up", mut: "bg-white/[0.07] text-white/70" }[tone];
  return <span className={clsx("rounded px-1 py-px text-[9px] font-bold uppercase leading-none tracking-wide", cls)}>{children}</span>;
}


export function TrendingBar() {
  const router = useRouter(); // chips are warmed on hover / touch / focus (lib/client/warmRoute.ts)
  const path = usePathname();
  const starkRoute = useStarkpadActive();
  // Only where you are looking for a token (Discover, token and chain pages, the board): on a swap, a bridge or a form
  // it is one more moving strip between you and the task.
  const browsing = path === "/" || path === "/unipad" || path === "/board" || path === "/upcoming" || path.startsWith("/token/") || path.startsWith("/chain/");
  // The Elysium site shows it too, on Elysium's launches (the feed ranks them with Arc's, by the same signals; owner
  // 2026-11-03: "it needs to show buys and sells and mcap just like arc")
  const hidden = !browsing || starkRoute || path === "/starknet" || path.startsWith("/starknet/");
  const q = usePoll<BarResult>(hidden ? null : withBase("/api/trending/bar"), { every: 30_000, persist: true });

  const [win, setWin] = useState<BarWindow>("1h");
  const [chain, setChain] = useState("all");
  useEffect(() => {
    try {
      const p = JSON.parse(localStorage.getItem(PREF) || "{}");
      if (WINDOWS.includes(p.win)) setWin(p.win);
      if (typeof p.chain === "string") setChain(p.chain);
    } catch { /* storage blocked */ }
    // the Elysium site lists Elysium's own (an Arc token there would only send the visitor back to unipad.club)
    if (isElyspadHost(window.location.hostname)) setChain("elysium-mainnet");
  }, []);
  const save = (next: { win?: BarWindow; chain?: string }) => {
    try { localStorage.setItem(PREF, JSON.stringify({ win, chain, ...next })); } catch { /* storage blocked */ }
  };

  const list = useMemo(() => {
    const d = q.data;
    if (!d?.order) return null;
    const by = new Map(d.items.map((i) => [i.id, i]));
    return (d.order[win] ?? []).map((id) => by.get(id)).filter((i): i is BarItem => !!i && (chain === "all" || i.chain === chain) && !(i.chain === "elysium-mainnet" && hiddenOnHost(window.location.hostname, i.address))).slice(0, 20);
  }, [q.data, win, chain]);

  // ── the drift ──
  const scroller = useRef<HTMLDivElement>(null);
  const paused = useRef(false);
  const [tip, setTip] = useState<{ item: BarItem; x: number } | null>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !list?.length) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0, last = 0, acc = 0;
    const step = (ts: number) => {
      const dt = last ? Math.min(64, ts - last) : 0;
      last = ts;
      if (!paused.current && !document.hidden && el.scrollWidth > el.clientWidth + 4) {
        acc += (SPEED_PX_S * dt) / 1000;
        const whole = Math.floor(acc);
        if (whole) {
          acc -= whole;
          const half = el.scrollWidth / 2; // the list is rendered twice for a seamless loop
          el.scrollLeft = el.scrollLeft + whole >= half ? el.scrollLeft + whole - half : el.scrollLeft + whole;
        }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [list]);

  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showTip = useCallback((item: BarItem, target: HTMLElement) => {
    const host = scroller.current?.parentElement;
    if (!host) return;
    const r = target.getBoundingClientRect(), h = host.getBoundingClientRect();
    setTip({ item, x: Math.max(8, Math.min(h.width - 248, r.left - h.left)) });
  }, []);
  const hideTip = useCallback(() => setTip(null), []);
  useEffect(() => {
    paused.current = !!tip;
    if (!tip) return;
    // a tip is anchored where its chip WAS: any scroll or a tap elsewhere closes it
    const close = (e: Event) => { if (e.type === "scroll" || !(e.target as Element)?.closest?.("[data-trend-chip]")) setTip(null); };
    const el = scroller.current;
    document.addEventListener("pointerdown", close, true);
    el?.addEventListener("scroll", close, { passive: true });
    return () => { document.removeEventListener("pointerdown", close, true); el?.removeEventListener("scroll", close); };
  }, [tip]);

  if (hidden || (list && list.length === 0 && chain === "all")) return null;
  const loop = list && list.length > 4 ? [...list, ...list] : list;

  return (
    <div className="relative border-b border-white/[0.06] bg-black/20">
      <div className="mx-auto flex h-9 max-w-7xl items-center gap-2 px-3 sm:px-4 [@media(pointer:coarse)]:h-11">
        <span className="flex shrink-0 items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-acc">
          <Trending size={12} /> <span className="hidden md:inline">Trending</span>
        </span>
        <div role="radiogroup" aria-label="Trending window" className="flex shrink-0 rounded-md bg-white/[0.05] p-0.5">
          {WINDOWS.map((w) => (
            <button key={w} type="button" role="radio" aria-checked={win === w} onClick={() => { setWin(w); save({ win: w }); }}
              className={clsx("min-w-[30px] rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold transition [@media(pointer:coarse)]:min-h-8 [@media(pointer:coarse)]:min-w-9 [@media(pointer:coarse)]:text-[11px]", win === w ? "bg-acc/20 text-acc" : "text-mut hover:text-fg")}>
              {w}
            </button>
          ))}
        </div>
        {(q.data?.chains.length ?? 0) > 1 && (
          <select value={chain} onChange={(e) => { setChain(e.target.value); save({ chain: e.target.value }); }} aria-label="Trending chain"
            className="h-6 max-w-[96px] shrink-0 cursor-pointer rounded-md border border-white/10 bg-white/[0.04] px-1 text-[10px] text-mut outline-none hover:text-fg sm:max-w-[120px]">
            <option value="all">All chains</option>
            {q.data!.chains.map((c) => <option key={c} value={c}>{networkOf(c)?.label ?? c}</option>)}
          </select>
        )}
        <div
          ref={scroller}
          aria-label="Trending tokens"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [mask-image:linear-gradient(to_right,transparent,#000_14px,#000_calc(100%-20px),transparent)] [&::-webkit-scrollbar]:hidden"
          onPointerEnter={(e) => { if (e.pointerType === "mouse") paused.current = true; }}
          onPointerLeave={(e) => { if (e.pointerType === "mouse" && !tip) paused.current = false; }}
          onTouchStart={() => { paused.current = true; }}
          onTouchEnd={() => { setTimeout(() => { if (!tip) paused.current = false; }, 2500); }}
          onFocus={() => { paused.current = true; }}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) { paused.current = false; hideTip(); } }}
        >
          {!list && Array.from({ length: 6 }, (_, i) => <span key={i} aria-hidden className="skeleton h-[26px] w-[132px] shrink-0 rounded-lg [@media(pointer:coarse)]:h-9" />)}
          {list && list.length === 0 && <span className="min-w-0 truncate whitespace-nowrap pl-3.5 text-[11px] text-mut">Nothing trending on this chain yet.</span>}
          {loop?.map((t, i) => {
            const wv = t.w[win];
            const pct = wv.pct;
            const dup = i >= (list?.length ?? 0);
            return (
              <Link
                key={`${t.id}:${i}`}
                href={t.href}
                prefetch={false}
                tabIndex={dup ? -1 : undefined}
                aria-hidden={dup || undefined}
                aria-label={`${t.symbol} on ${networkOf(t.chain)?.label ?? t.chain}${pct !== null ? `, ${fmtPct(pct, { sign: true, dp: 1 })} ${win}` : ""}${wv.rising ? ", rising" : ""}. ${t.why}`}
                data-trend-chip
                className="flex h-[26px] shrink-0 items-center gap-1.5 rounded-lg px-1.5 text-[12px] transition hover:bg-white/[0.06] focus-visible:bg-white/[0.06] [@media(pointer:coarse)]:h-9"
                onPointerEnter={(e) => { if (e.pointerType === "mouse") { showTip(t, e.currentTarget); warmRoute(router, t.href); } }}
                onPointerLeave={(e) => { if (e.pointerType === "mouse") hideTip(); }}
                onFocus={(e) => { showTip(t, e.currentTarget); warmRoute(router, t.href); }}
                onTouchStart={(e) => { warmRoute(router, t.href); const el = e.currentTarget; hold.current = setTimeout(() => showTip(t, el), 450); }}
                onTouchEnd={(e) => { if (hold.current) clearTimeout(hold.current); if (tip?.item.id === t.id) e.preventDefault(); }}
                onTouchMove={() => { if (hold.current) clearTimeout(hold.current); }}
                onContextMenu={(e) => { if (tip) e.preventDefault(); }}
              >
                <span className={clsx("font-mono text-[10px]", (i % (list?.length || 1)) < 3 ? "text-acc" : "text-mut")}>#{(i % (list?.length || 1)) + 1}</span>
                <span className="relative shrink-0">
                  <Avatar address={t.address} symbol={t.symbol} logo={t.logo} size={18} />
                  <span className="absolute -bottom-0.5 -right-1 grid h-[11px] w-[11px] place-items-center overflow-hidden rounded-full bg-ink" title={networkOf(t.chain)?.label ?? t.chain}>
                    <ChainLogo chainKey={t.chain} color={networkOf(t.chain)?.color} label={networkOf(t.chain)?.label} size={9} shape="coin" />
                  </span>
                </span>
                <span className="max-w-[84px] truncate font-semibold text-fg">{t.symbol}</span>
                <Spark pts={t.spark} up={pct === null ? null : pct >= 0} />
                {pct !== null
                  ? <span className={clsx("font-mono text-[11px] tabular-nums", pct >= 0 ? "text-up" : "text-down")}>{fmtPct(pct, { sign: true, dp: 1 })}</span>
                  : t.mcapUsd > 0 && <span className="font-mono text-[11px] tabular-nums text-mut" title={`No ${win} price change yet`}>{fmtUsdCompact(t.mcapUsd)}</span>}
                {wv.rising && <Badge tone="up">rising</Badge>}
                {t.isNew && <Badge tone="acc">new</Badge>}
                {t.graduated && <Badge tone="mut">grad</Badge>}
              </Link>
            );
          })}
        </div>
      </div>
      {tip && (
        <div role="tooltip" className="pointer-events-none absolute top-full z-50 mt-1 w-60 rounded-xl border border-white/10 bg-[rgb(var(--surface-strong-rgb,23_20_54))] p-2.5 text-[11px] shadow-xl" style={{ left: tip.x }}>
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-semibold text-fg">{tip.item.name}</span>
            <span className="font-mono text-mut">{tip.item.priceUsd > 0 ? fmtUsd(tip.item.priceUsd) : ""}</span>
          </div>
          <div className="mt-1 leading-snug text-mut">{tip.item.why || "Ranked on what could be read."}</div>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-mut">
            {WINDOWS.map((w) => <span key={w}>{w} {tip.item.w[w].pct === null ? "-" : fmtPct(tip.item.w[w].pct, { sign: true, dp: 1 })}</span>)}
            {tip.item.score !== null && <span>score {tip.item.score.toFixed(0)}</span>}
            {tip.item.copies > 0 && <span>{tip.item.copies} copycat{tip.item.copies === 1 ? "" : "s"} hidden</span>}
          </div>
        </div>
      )}
    </div>
  );
}
