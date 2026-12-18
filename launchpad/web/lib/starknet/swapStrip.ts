// STARKPad's LIVE SWAPS STRIP (Discover, 2026-12-08): the pure rules. The strip shows the newest LANDED trades of the
// tokens on screen, straight from the tab's one price stream (lib/client/snLivePrices.ts useSnTrades). Owner rule: a
// trade shows only after its success receipt, so the strip never invents or predicts one. It opens with the newest
// STORED landed trades (seedSwaps, GET /api/starknet/recent-swaps; owner 2026-12-09: "the trade history is not
// active"), then adds what the stream delivers: once per transaction + token + side, newest first.

/** One landed trade as the stream sends it (lib/starknet/priceBus.ts TradeEvent). */
export interface SwapIn { t: string; s: "buy" | "sell"; v: number; h: string; at: number; /** the ticker, when the server knows it */ y?: string }
export interface SwapChip extends SwapIn { key: string }

/** How many chips the strip keeps (older ones leave from the end). */
export const SWAP_STRIP_MAX = 12;
/** The strip's fixed height (px): it holds its place before the first trade, so nothing below it ever moves. */
export const SWAP_STRIP_PX = 44;

export const swapKey = (x: Pick<SwapIn, "t" | "s" | "h">) => `${x.h}|${x.t}|${x.s}`;

/** `prev` with `batch` put in front (newest first), each trade once, at most `max`. Returns `prev` itself when nothing new. */
export function mergeSwaps(prev: readonly SwapChip[], batch: readonly SwapIn[] | null | undefined, max = SWAP_STRIP_MAX): readonly SwapChip[] {
  if (!Array.isArray(batch) || !batch.length) return prev;
  const have = new Set(prev.map((p) => p.key));
  const add: SwapChip[] = [];
  for (const x of batch) {
    if (!x || typeof x.t !== "string" || !x.t || typeof x.h !== "string" || !x.h || (x.s !== "buy" && x.s !== "sell")) continue;
    const key = swapKey(x);
    if (have.has(key)) continue;
    have.add(key);
    const y = typeof x.y === "string" && /^[A-Za-z0-9._-]{1,24}$/.test(x.y) ? x.y : undefined;
    add.push({ t: x.t, s: x.s, v: Number.isFinite(x.v) && x.v > 0 ? x.v : 0, h: x.h, at: Number.isFinite(x.at) ? x.at : 0, key, ...(y ? { y } : {}) });
  }
  if (!add.length) return prev;
  add.sort((a, b) => b.at - a.at);
  return [...add, ...prev].slice(0, Math.max(1, max));
}

/** The first paint: `seed` (the newest stored landed trades) together with what the stream already delivered, each
 *  trade once, ALL ordered newest first (a seed answer that lands after a live trade never jumps ahead of it). */
export function seedSwaps(prev: readonly SwapChip[], seed: readonly SwapIn[] | null | undefined, max = SWAP_STRIP_MAX): readonly SwapChip[] {
  if (!Array.isArray(seed) || !seed.length) return prev;
  const all = mergeSwaps([], [...prev, ...seed], Number.MAX_SAFE_INTEGER);
  return all.length ? all.slice(0, Math.max(1, max)) : prev;
}

/** "Buy $ABC $1.2K"; an unknown ticker or value reads "-". */
export function swapLabel(x: Pick<SwapIn, "s" | "v">, symbol: string | undefined, usd: (n: number) => string): string {
  return `${x.s === "buy" ? "Buy" : "Sell"} ${symbol ? `$${symbol}` : "-"} ${x.v > 0 ? usd(x.v) : "-"}`;
}
