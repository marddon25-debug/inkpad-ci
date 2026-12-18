"use client";
// Shared by the market grid (MarketGrid.tsx) and STARKPad's trending bar (StarkpadTrendingBar.tsx).
import { useEffect, useRef, useState } from "react";
import { flashDiff, flashSnap, FLASH_MAX, FLASH_MS, tokenKey, type FlashKind, type FlashSnap, type MarketItem } from "@/lib/starknet/marketGrid";

/** Landed-trade flashes: compared with the previous poll only (never on the first render), at most FLASH_MAX at once,
 *  each cleared after its own time (1 s, a big buy 3 s). Rules: lib/starknet/marketGrid.ts flashDiff. */
export function useFlashes(items: readonly MarketItem[] | null): Map<string, FlashKind> {
  const prev = useRef<Map<string, FlashSnap> | null>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [fl, setFl] = useState<Map<string, FlashKind>>(() => new Map());
  useEffect(() => {
    if (!items) return;
    const d = flashDiff(prev.current, items, FLASH_MAX);
    prev.current = new Map(items.map((i) => [tokenKey(i.token), flashSnap(i)]));
    if (!d.size) return;
    setFl((cur) => {
      const n = new Map(cur);
      for (const [k, kind] of d) {
        if (!n.has(k) && n.size >= FLASH_MAX) break;
        n.set(k, kind);
        clearTimeout(timers.current.get(k));
        timers.current.set(k, setTimeout(() => { timers.current.delete(k); setFl((m) => { const x = new Map(m); x.delete(k); return x; }); }, FLASH_MS[kind]));
      }
      return n;
    });
  }, [items]);
  useEffect(() => () => { for (const t of timers.current.values()) clearTimeout(t); }, []);
  return fl;
}
