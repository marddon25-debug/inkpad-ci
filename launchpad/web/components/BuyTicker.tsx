"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, m, useReducedMotion } from "framer-motion";
import { usePathname } from "next/navigation";
import { useChain } from "./ChainProvider";
import { useStarkpadActive } from "./starknet/StarkpadTheme";
import { withBase } from "@/lib/basePath";
import { Avatar } from "./ui";
import { Bolt, CaretUp, Close } from "./icons";
import { shortAddr } from "@/lib/format";
import { readUsd } from "@/lib/usd";

interface RecentBuy {
  token: string;
  symbol: string;
  name: string;
  logo: string;
  time: number;
  usd: number;
  baseAmount: number;
  quoteSymbol: string;
  /** The rate and the reads that failed - see lib/server/recentBuys.ts. The ticker used to
   *  get the product alone and test `usd > 0`, which is true of `baseAmount * <the anchor>`
   *  as well as of a real quote, so a refused CoinGecko put "$600.00" in the corner of the
   *  screen for a 1 WBNB buy. */
  quoteUsd: number;
  unread: string[];
  tokenAmount: number;
  buyer: string;
  txHash: string;
}

// 20s (was 10s): this runs on EVERY page of the site, so it was the app's most frequent request.
const POLL_MS = 20_000;
const VISIBLE_MAX = 4; // oldest is dropped past this
const SHOW_MS = 7000; // how long one notification lingers
const SEEN_MAX = 300; // bound the de-dupe memory of a long-lived tab
const OVERLAP_MS = 5000; // re-ask slightly into the past so a same-second trade isn't missed
const MUTE_KEY = "ignite.buyTicker"; // "off" mutes; cleared by "Clear saved data"

/** The one line of money on a notification, through the one doctrine (`lib/usd.ts`). There
 *  is no `source` here: a buy that is being announced was, by construction, read - what can
 *  be missing is only the USD reference, and then it prints the size in the unit it was
 *  actually paid in ("1 WBNB") rather than in a constant with a dollar sign on it. */
const size = (b: RecentBuy) =>
  readUsd({ data: b, usd: b.usd, base: b.baseAmount, quoteSymbol: b.quoteSymbol, rate: b.quoteUsd });

/** Live "someone just bought" notifications, stacked bottom-left (the toast stack owns
 *  bottom-right). Only buys that land AFTER mount are announced - the first poll exists
 *  purely to seed the de-dupe set, so loading a page never sprays a backlog. */
export function BuyTicker() {
  const { chain } = useChain();
  // STARKPad pages: the ticker announces EVM pad buys, nothing a Starknet visitor trades.
  const path = usePathname();
  const starkRoute = useStarkpadActive();
  const stark = path === "/starknet" || path.startsWith("/starknet/") || starkRoute;
  const reduce = useReducedMotion();
  // null = the stored preference has not been read yet; polling waits for it so a muted
  // visitor never issues a single request.
  const [muted, setMuted] = useState<boolean | null>(null);
  const [items, setItems] = useState<(RecentBuy & { id: string; expires: number })[]>([]);

  const seen = useRef(new Set<string>());
  const seenOrder = useRef<string[]>([]);
  const primed = useRef(false);
  const since = useRef(0);

  useEffect(() => {
    try {
      setMuted(localStorage.getItem(MUTE_KEY) === "off");
    } catch {
      setMuted(false); // storage blocked (private mode) - default to showing the ticker
    }
  }, []);

  const setMute = useCallback((off: boolean) => {
    setMuted(off);
    if (off) setItems([]);
    try {
      localStorage.setItem(MUTE_KEY, off ? "off" : "on");
    } catch {
      /* preference just won't persist */
    }
  }, []);

  /** Records a txHash and reports whether it was new. Bounded: oldest hashes are evicted. */
  const isNew = useCallback((hash: string) => {
    if (seen.current.has(hash)) return false;
    seen.current.add(hash);
    seenOrder.current.push(hash);
    if (seenOrder.current.length > SEEN_MAX) {
      for (const h of seenOrder.current.splice(0, seenOrder.current.length - SEEN_MAX)) seen.current.delete(h);
    }
    return true;
  }, []);

  // Switching chains must not carry another network's buys (or its de-dupe state) over.
  useEffect(() => {
    seen.current = new Set();
    seenOrder.current = [];
    primed.current = false;
    since.current = 0;
    setItems([]);
  }, [chain]);

  useEffect(() => {
    if (muted !== false || stark) return;
    let alive = true;

    async function poll() {
      try {
        // No per-tab `since` in the URL: de-duping on txHash (isNew) already drops repeats, and a
        // URL that is identical for every visitor is one the CDN can answer without the function.
        const r = await fetch(withBase(`/api/recent-buys?chain=${chain}`), { cache: "no-store" });
        if (!r.ok) return;
        const j = (await r.json()) as { buys?: RecentBuy[] };
        if (!alive) return;
        const buys = (Array.isArray(j.buys) ? j.buys : []).filter((b) => b && typeof b.txHash === "string" && typeof b.token === "string");
        const newest = buys.reduce((m, b) => Math.max(m, b.time * 1000), 0);
        if (newest > 0) since.current = Math.max(since.current, newest - OVERLAP_MS);

        // The response is newest-first; walk it in that order so the freshest buy ends
        // up on top of the stack after the reverse below.
        const fresh = buys.filter((b) => isNew(b.txHash));
        if (!primed.current) {
          primed.current = true; // first response only seeds the de-dupe set
          return;
        }
        if (fresh.length === 0) return;
        const now = Date.now();
        const add = fresh
          .slice(0, VISIBLE_MAX)
          .reverse()
          .map((b) => ({ ...b, id: b.txHash, expires: now + SHOW_MS }));
        setItems((s) => [...s, ...add].slice(-VISIBLE_MAX));
      } catch {
        /* a dropped poll is not worth surfacing - the next one recovers */
      }
    }

    void poll();
    const t = setInterval(() => {
      if (!document.hidden) void poll();
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [chain, muted, isNew, stark]);

  // One sweep for every notification, instead of a timer per item to track and clear.
  useEffect(() => {
    if (items.length === 0) return;
    const t = setInterval(() => {
      const now = Date.now();
      setItems((s) => (s.some((x) => x.expires <= now) ? s.filter((x) => x.expires > now) : s));
    }, 500);
    return () => clearInterval(t);
  }, [items.length]);

  if (muted === null) return null;

  if (muted) {
    return (
      <button
        type="button"
        onClick={() => setMute(false)}
        title="Show live buy notifications"
        className="btn-ghost fixed bottom-4 left-4 z-40 !px-3 !py-1.5 text-[11px] text-mut"
      >
        <Bolt size={12} /> Buy alerts off
      </button>
    );
  }

  return (
    <div
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed bottom-4 left-4 z-40 flex w-[min(88vw,300px)] flex-col gap-2"
    >
      <AnimatePresence initial={false}>
        {items.map((b) => (
          <m.div
            key={b.id}
            layout={!reduce}
            initial={reduce ? { opacity: 0 } : { opacity: 0, x: -24, scale: 0.96 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, x: -24, scale: 0.94 }}
            transition={reduce ? { duration: 0.12 } : { type: "spring", stiffness: 380, damping: 30 }}
            className="pointer-events-auto relative"
          >
            <Link
              href={`/token/${b.token}`}
              className="glass flex items-center gap-2.5 rounded-xl border-up/25 bg-up/[0.06] py-2 pl-2.5 pr-8 transition hover:border-up/50"
            >
              <Avatar address={b.token} symbol={b.symbol} logo={b.logo} size={30} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                  <CaretUp size={11} className="text-up" />
                  <span className="text-up">Buy</span>
                  <span className="truncate text-fg">{b.symbol}</span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-mut" title={size(b).title || undefined}>
                  {size(b).text}
                  <span className="text-mut/60"> · {shortAddr(b.buyer)}</span>
                </div>
              </div>
            </Link>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setItems((s) => s.filter((x) => x.id !== b.id))}
              className="absolute right-1.5 top-1.5 rounded-md p-1 text-mut transition hover:bg-white/10 hover:text-fg"
            >
              <Close size={11} />
            </button>
          </m.div>
        ))}
      </AnimatePresence>
      {/* Only offered alongside a live notification - an always-on control in the corner
          would be permanent clutter for the majority who never mute. */}
      {items.length > 0 && (
        <button
          type="button"
          onClick={() => setMute(true)}
          title="Mute live buy notifications"
          className="pointer-events-auto self-start rounded-lg px-1.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-mut/70 transition hover:text-fg"
        >
          Mute buy alerts
        </button>
      )}
    </div>
  );
}
