"use client";
// The figure for the amount that stands in the trade box. The first digit is answered as fast as a node can be asked: there
// is no wait for the typing to end, only a tenth of a second between two questions. After that the same amount is asked
// again every few seconds while the page is on screen, right away when somebody comes back to it, and as the finger or the
// pointer comes to the button (`soon`): what is sent was then played a moment ago.
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { quoteMoveBps } from "@/lib/autoSlippage";
import { afterFailedReading, LAP_MS, type Step } from "@/lib/inkpad/liveQuote";
import { quoteOf, type Deal, type Quote } from "@/lib/inkpad/swap/client";
import type { Route } from "@/lib/inkpad/swap/route";
import { isRefused } from "@/lib/inkpad/swap/sim";

const GAP_MS = 110, AGAIN_MS = 1_500, YOUNG_MS = 500;
const same = (q: Quote | null, d: Deal): q is Quote => !!q && q.side === d.side && q.amount === d.amount && (d.side === "buy" || q.lent === (!d.who || !!d.short));

export interface Reading {
  /** the last played trade: of this amount when `exact`, else of the one before it */ quote: Quote | null; exact: boolean;
  /** why there is no figure */ no: unknown; /** how far one amount moved from one reading to the next, lately */ steps: readonly Step[];
  again: () => void; /** a press is about to come */ soon: () => void;
  /** the answer that is still on its way, for a press that comes before it */ coming: () => Promise<Quote> | null; /** a trade that was played elsewhere: the figure when it is of this very amount */ take: (q: Quote) => void;
}

/** `deal` null: nothing to ask. `rest`: a trade is on its way and reads for itself. */
export function useInkQuote(ways: readonly Route[] | null, deal: Deal | null, rest: boolean): Reading {
  const [quote, setQuote] = useState<Quote | null>(null), [no, setNo] = useState<{ id: string; e: unknown } | null>(null);
  const [lap, again] = useReducer((n: number) => n + 1, 0);
  const last = useRef<Quote | null>(null), asked = useRef(0), open = useRef<{ q: Promise<Quote>; id: string; ways: readonly Route[] } | null>(null), steps = useRef<Step[]>([]);
  const id = deal && ways?.length ? `${deal.side}:${deal.amount}:${deal.who ?? ""}:${deal.short ? 1 : 0}` : "";
  const now = useRef(deal);
  now.current = deal;
  useEffect(() => {
    const d = now.current;
    if (!id || !d || !ways || rest) return;
    let dead = false, timer = 0;
    // (a page nobody looks at does not ask again and again; an amount just typed, or a press that was stopped, is asked for)
    const next = (ms: number, wanted = false) => { window.clearTimeout(timer); timer = window.setTimeout(() => { if (wanted || document.visibilityState !== "hidden") ask(); }, ms); };
    const ask = () => {
      const mine = open.current = { q: quoteOf(ways, d), id, ways }, closed = () => { if (open.current === mine) open.current = null; };
      asked.current = Date.now();
      mine.q.finally(closed).then((q) => {
        if (dead) return;
        const before = last.current;
        if (same(before, d)) steps.current = [...steps.current, { at: Date.now(), bps: quoteMoveBps(before.out, q.out) }].slice(-12);
        last.current = q; setQuote(q); setNo(null); next(LAP_MS);
      }, (e: unknown) => {
        if (dead) return;
        const old = same(last.current, d) ? last.current : null;
        // the chain's no stands at once; a line that breaks leaves the last figure up for a while
        if (isRefused(e) || afterFailedReading(old ? Date.now() - old.at : null) === "say") { last.current = null; setQuote(null); setNo({ id, e }); }
        next(isRefused(e) && e.why !== "soon" ? LAP_MS : AGAIN_MS);
      });
    };
    const back = () => { if (document.visibilityState === "visible" && Date.now() - asked.current > LAP_MS) next(0); };
    document.addEventListener("visibilitychange", back);
    next(Math.max(0, GAP_MS - (Date.now() - asked.current)), true);
    return () => { dead = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", back); };
  }, [id, ways, rest, lap]);
  const fits = !!deal && same(quote, deal);
  return { quote: quote && deal && quote.side === deal.side ? quote : null, exact: fits, no: no && no.id === id ? no.e : null, steps: steps.current, again: useCallback(() => again(), []), soon: useCallback(() => { if (!open.current && Date.now() - asked.current > YOUNG_MS) again(); }, []),
    coming: () => { const o = open.current; return o && o.id === id && o.ways === ways ? o.q : null; }, take: useCallback((q: Quote) => { if (now.current && same(q, now.current)) { last.current = q; setQuote(q); setNo(null); } }, []) };
}
