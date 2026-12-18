// Every landed trade flashes its token's card (owner 2026-12-07: "on every single buy or sell, it needs to show in the
// dapp on the token card with a flashy green highlight or red"): market grid, featured card, trending chip, terminal
// header. Server: a read's landed trades, legs merged per tx first (lib/tapeLegs.ts), recent only, go out as `trade`
// events (lib/starknet/priceBus.ts). Browser: one flash per trade, at most FLASH_MAX_PER_S per card (a burst is never a
// strobe), each FLASH_MS; a hidden tab takes none. Pure: scripts/sn-trade-flash.test.mjs.
import { mergeTxLegs, type TapeLeg } from "@/lib/tapeLegs";

/** a trade older than this (unix s) when first read is history, not a flash */
export const TRADE_MAX_AGE_S = 180;
export const FLASH_MS = 600;
/** A buy holds longer (owner 2026-12-09: "if there are buys, it needs to be flashy on their cards on discover page"):
 *  three beats of the glow on a Discover card, with the buy's size popped on it. A sell keeps the short glow. */
export const BUY_FLASH_MS = 1_600;
export const flashMs = (side: "buy" | "sell"): number => (side === "buy" ? BUY_FLASH_MS : FLASH_MS);
export const FLASH_MAX_PER_S = 3;

export interface TradeHit { side: "buy" | "sell"; valueUsd: number; txHash: string; time: number }

/** A read's recent landed trades, one per tx + wallet + side (pool legs merged), oldest first. */
export function tradeEventsOf(trades: readonly (TapeLeg & { pending?: boolean })[], nowSec: number, maxAgeS = TRADE_MAX_AGE_S): TradeHit[] {
  const out: TradeHit[] = [];
  for (const t of mergeTxLegs(trades.filter((x) => !x.pending))) {
    if ((t.side !== "buy" && t.side !== "sell") || !t.txHash || !(t.time > 0) || nowSec - t.time > maxAgeS) continue;
    out.push({ side: t.side, valueUsd: Number.isFinite(t.valueUsd) && t.valueUsd > 0 ? t.valueUsd : 0, txHash: t.txHash, time: t.time });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** The per-card rate cap: true (and counted) when the card flashed fewer than `max` times in the last second. */
export function admitFlash(hist: Map<string, number[]>, key: string, nowMs: number, max = FLASH_MAX_PER_S, windowMs = 1_000): boolean {
  const h = (hist.get(key) ?? []).filter((t) => nowMs - t < windowMs);
  if (h.length >= max) { hist.set(key, h); return false; }
  h.push(nowMs);
  hist.set(key, h);
  if (hist.size > 2_000) hist.delete(hist.keys().next().value as string);
  return true;
}

/** The card's attribute value: "buy-0" / "sell-1"; the parity alternates so back-to-back flashes restart the animation. */
export const flashAttr = (side: "buy" | "sell", n: number) => `${side}-${n % 2}`;
