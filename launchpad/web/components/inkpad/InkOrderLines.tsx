"use client";
// The wallet's resting orders, handed to the chart as lines. A part of its own: with it comes the code that places and cancels
// orders, and the chart loads it only where such orders are switched on.
import { useEffect } from "react";
import { useOrderLines, type MarkerLine } from "@/components/orders/useOrderLines";

export function InkOrderLines({ chainId, token, onLines }: { chainId: number; token: string; onLines: (lines: MarkerLine[]) => void }) {
  const lines = useOrderLines(chainId, token);
  useEffect(() => { onLines(lines); }, [lines, onLines]);
  return null;
}
