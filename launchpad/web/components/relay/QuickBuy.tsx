"use client";
// Discover's quick-buy: buy a launch from its card without opening the token page, paying on its
// chain (direct) or from any chain the connected wallet is on (Relay). Same execution paths as
// the token page's buy panel (lib/client/exec.ts tradeClient / components/relay/RelayBuy.tsx).
import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { CHAINS, requiresConnectedWallet } from "@/lib/chains";
import { Bolt } from "@/components/icons";

// The panel (quote + trade engine, Relay, fee summary: ~137 KB gz) renders only after "Buy" is tapped, so it is its own
// chunk; the first card on a page fetches it once the browser is idle, keeping that first tap instant.
const loadPanel = () => import("./QuickBuyPanel").then((m) => m.QuickBuyPanel);
const QuickBuyPanel = dynamic(loadPanel, { ssr: false });
let panelAsked = false;

export interface QuickBuyToken { address: string; symbol: string; chain: string; family?: string; quoteSymbol?: string }

/** Only for EVM launches on a real network this deployment serves. */
export function quickBuyable(t: QuickBuyToken): boolean {
  const cfg = CHAINS.find((c) => c.key === t.chain);
  return !!cfg && cfg.kind !== "move" && requiresConnectedWallet(cfg) && /^0x[0-9a-fA-F]{40}$/.test(t.address);
}

export function QuickBuy({ t, className }: { t: QuickBuyToken; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (panelAsked) return;
    panelAsked = true;
    const w = window as unknown as { requestIdleCallback?: (cb: () => void) => number };
    if (w.requestIdleCallback) w.requestIdleCallback(() => void loadPanel());
    else setTimeout(() => void loadPanel(), 2_000);
  }, []);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", key); };
  }, [open]);
  if (!quickBuyable(t)) return null;
  return (
    <div ref={ref} className={clsx("relative", className, open && "!opacity-100")} data-quick-buy={`${t.chain}:${t.address}`} data-open={open || undefined}>
      <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen((v) => !v); }} aria-expanded={open} aria-haspopup="dialog"
        className="btn-primary btn-sm gap-1 !min-h-8 !px-2.5 !text-[12px] shadow-lg" aria-label={`Quick buy $${t.symbol}`}>
        <Bolt size={12} /> Buy
      </button>
      {open && <QuickBuyPanel t={t} onClose={() => setOpen(false)} />}
    </div>
  );
}
