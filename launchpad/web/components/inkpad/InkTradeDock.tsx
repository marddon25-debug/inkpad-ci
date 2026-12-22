"use client";
// The token's live price and Buy / Sell, always in reach while the trade box is off screen (on a wide screen that is only
// when its column is too tall to stay beside the trades).
// A tap opens the trade box on that side (the shared TradePanel listens for "trade:side"). It never sends a trade.
import { useEffect, useState } from "react";
import { InkChange } from "./inkBits";

const calm = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export function InkTradeDock({ symbol, price, change }: { symbol: string; price: string; change: number | null }) {
  const [away, setAway] = useState(false);
  useEffect(() => {
    const el = document.getElementById("ink-trade");
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => setAway((es[es.length - 1]?.intersectionRatio ?? 0) < 0.35), { threshold: [0, 0.35] });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const open = (side: "buy" | "sell") => {
    window.dispatchEvent(new CustomEvent("trade:side", { detail: side }));
    document.getElementById("ink-trade")?.scrollIntoView({ behavior: calm() ? "auto" : "smooth", block: "center" });
  };
  if (!away) return null;
  return (
    <div className="ink-dock fixed inset-x-0 z-30 flex items-center gap-2.5 px-3 py-2" data-ink-dock>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[11px] font-semibold leading-4 text-mut"><bdi dir="ltr">${symbol || "-"}</bdi></div>
        <div className="flex items-baseline gap-1.5"><span key={price} className="lq-num lq-roll truncate text-[19px] leading-6">{price}</span>{change !== null ? <InkChange pct={change} className="!bg-transparent !px-0 !py-0 !text-[11px]" /> : null}</div>
      </div>
      <button type="button" onClick={() => open("buy")} className="ink-dock-buy min-h-[44px] w-[88px] rounded-xl text-[14px] font-bold">Buy</button>
      <button type="button" onClick={() => open("sell")} className="ink-dock-sell min-h-[44px] w-[88px] rounded-xl text-[14px] font-bold">Sell</button>
    </div>
  );
}
