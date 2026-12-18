"use client";
// Live pool state for an Arc launcher token, for INSTANT local quotes (lib/arcV4Quote.ts): one shared EventSource per
// token (/api/live/stream?pool=1): a `pool` snapshot on connect, then sqrtPriceX96 + liquidity on every swap (the
// PoolManager Swap feed). No read per keystroke; the venue simulate stays the exact quote the trade uses.
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import type { V4PoolState } from "@/lib/arcV4Quote";

export interface ArcPoolLive { state: V4PoolState; feeBps: number; at: number }
type Sub = (p: ArcPoolLive | null) => void;
interface Feed { es: EventSource | null; subs: Set<Sub>; last: ArcPoolLive | null; meta: { lower: number; upper: number; t0: boolean; feeBps: number; posL: bigint } | null;
  /** the token's live USD price (the same stream's `p` events): instant estimates when the pool state never comes */
  price?: number | null; priceSubs?: Set<(p: number | null) => void> }
/** The liquidity to quote with: the pool's active liquidity, or, while the price sits OUTSIDE the launch range (active
 *  = 0), the launch position's own liquidity; the quote then starts at the range edge like the chain's swap does.
 *  Quoting with 0 said "would move the price too far" on 6 of 8 live pools (audit R5T-1). */
const liqFor = (active: bigint, posL: bigint) => (active > 0n ? active : posL);
const feeds = new Map<string, Feed>();

function open(token: string, f: Feed) {
  if (typeof EventSource === "undefined") return;
  const es = new EventSource(withBase(`/api/live/stream?chain=arc-mainnet&pool=1&tokens=${token}`));
  f.es = es;
  const emit = () => { for (const s of f.subs) s(f.last); };
  es.addEventListener("pool", (e) => {
    try {
      const d = JSON.parse((e as MessageEvent).data);
      f.meta = { lower: d.lower, upper: d.upper, t0: !!d.t0, feeBps: Number(d.feeBps) || 0, posL: BigInt(d.posLiquidity ?? 0) };
      f.last = { state: { sqrtPriceX96: BigInt(d.sqrtPriceX96), liquidity: liqFor(BigInt(d.liquidity), f.meta.posL), lower: d.lower, upper: d.upper, tokenIsCurrency0: !!d.t0, lpFeePips: 0 }, feeBps: f.meta.feeBps, at: Date.now() };
      emit();
    } catch { /* malformed */ }
  });
  es.addEventListener("p", (e) => {
    try {
      const d = JSON.parse((e as MessageEvent).data);
      if (typeof d.p === "number" && d.p > 0) { f.price = d.p; for (const s of f.priceSubs ?? []) s(d.p); }
      if (!d.s || !f.meta) return;
      f.last = { state: { sqrtPriceX96: BigInt(d.s), liquidity: liqFor(BigInt(d.L), f.meta.posL), lower: f.meta.lower, upper: f.meta.upper, tokenIsCurrency0: f.meta.t0, lpFeePips: 0 }, feeBps: f.meta.feeBps, at: Date.now() };
      emit();
    } catch { /* malformed */ }
  });
  // A refused stream (old server, flag off, busy) closes: the panel just keeps its simulate-only quotes.
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) f.es = null; };
}

/** The token's live pool state (null until the first snapshot, or when the token is not a launcher pool). */
export function useArcPoolLive(token: string | undefined, enabled = true): ArcPoolLive | null {
  const [v, setV] = useState<ArcPoolLive | null>(null);
  useEffect(() => {
    if (!enabled || !token || !/^0x[0-9a-fA-F]{40}$/.test(token)) { setV(null); return; }
    const t = token.toLowerCase();
    let f = feeds.get(t);
    if (!f) { f = { es: null, subs: new Set(), last: null, meta: null }; feeds.set(t, f); open(t, f); }
    const sub: Sub = (p) => setV(p);
    f.subs.add(sub);
    setV(f.last);
    return () => {
      const g = feeds.get(t);
      if (!g) return;
      g.subs.delete(sub);
      // Kept 30 s after the last viewer leaves (a tab switch back reuses it), then closed.
      if (!g.subs.size && !g.priceSubs?.size) setTimeout(() => { const h = feeds.get(t); if (h && !h.subs.size && !h.priceSubs?.size) { h.es?.close(); feeds.delete(t); } }, 30_000);
    };
  }, [token, enabled]);
  return v;
}

/** The token's live USD price from the same shared stream (null until the first tick). */
export function useArcLivePrice(token: string | undefined, enabled = true): number | null {
  const [v, setV] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled || !token || !/^0x[0-9a-fA-F]{40}$/.test(token)) { setV(null); return; }
    const t = token.toLowerCase();
    let f = feeds.get(t);
    if (!f) { f = { es: null, subs: new Set(), last: null, meta: null }; feeds.set(t, f); open(t, f); }
    const sub = (p: number | null) => setV(p);
    (f.priceSubs ??= new Set()).add(sub);
    setV(f.price ?? null);
    return () => {
      const g = feeds.get(t);
      if (!g) return;
      g.priceSubs?.delete(sub);
      if (!g.subs.size && !g.priceSubs?.size) setTimeout(() => { const h = feeds.get(t); if (h && !h.subs.size && !h.priceSubs?.size) { h.es?.close(); feeds.delete(t); } }, 30_000);
    };
  }, [token, enabled]);
  return v;
}
