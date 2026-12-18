"use client";
// Renders nothing: it only makes the EVM / Arc trade boxes part of the token page's first load again for every chain
// but Elysium. The page loads them through next/dynamic (so another launchpad's Elysium token never downloads them),
// and on its own that put the Arc trade box ~1.1 s after the price on a throttled phone (measured 2026-11-11, v436).
// app/(site)/token/[address]/layout.tsx renders this from the server for non-Elysium requests, so the chunks arrive
// with the page's own scripts and the page's import() resolves from memory.
import { TradePanel } from "@/components/TradePanel";
import { ArcVenueTrade } from "@/components/arc/ArcVenueTrade";

const KEEP = [TradePanel, ArcVenueTrade];

export function TradeChunksPreload() {
  void KEEP;
  return null;
}
