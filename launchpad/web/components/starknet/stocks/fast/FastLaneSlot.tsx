"use client";
// STARKPad stocks fast lane: the ONE integration point in the route B stocks tab. It wraps the standard trade box:
//   <FastLaneSlot stock={stock} config={config} ack={ack} live={live}> <TradeBox ... /> </FastLaneSlot>
// With NEXT_PUBLIC_STARKNET_STOCKS_FAST unset (the default) or lib/starknet/stockFast.json unfilled, FAST_ON is false
// at build time and this component returns its children unchanged: no request, no extra code loaded, nothing drawn.
import dynamic from "next/dynamic";
import { useEffect, useState, type ReactNode } from "react";
import FAST_JSON from "@/lib/starknet/stockFast.json";
import { fastBuildGate, fastStock, reasonText } from "@/lib/starknet/stockFast";
import type { RouteBConfig } from "@/lib/starknet/stockRouteB";
import { fastHealthApi, instantHealthApi } from "./api";

// (written out in full: Next inlines NEXT_PUBLIC_ values only for the literal process.env.NAME)
const GATE = fastBuildGate(process.env.NEXT_PUBLIC_STARKNET_STOCKS_FAST, FAST_JSON);
export const FAST_ON: boolean = GATE.on;
const FastLane = dynamic(() => import("./FastLane"), { ssr: false });
// instant mode (the primary path) only when the pinned file names a quote key; otherwise it is never loaded
const InstantBox = dynamic(() => import("./InstantBox"), { ssr: false });

export function FastLaneSlot({ stock, config, ack, live, children }: { stock: { ticker: string }; config: RouteBConfig; ack: boolean; live: boolean; children: ReactNode }) {
  const [health, setHealth] = useState<{ open: boolean; reason: string | null; text: string | null } | null>(null);
  const [instant, setInstant] = useState<{ open: boolean; reason: string | null } | null>(null);
  // set when instant mode said, before any confirm, that it can't take this trade: the order path takes over
  const [fallback, setFallback] = useState<string | null>(null);
  useEffect(() => {
    if (!GATE.on) return;
    let on = true;
    const read = () => {
      void fastHealthApi().then((h) => { if (on) setHealth(h); });
      if (GATE.config.quoteKey) void instantHealthApi().then((h) => { if (on) setInstant(h); });
    };
    read();
    const i = setInterval(read, 20_000);
    return () => { on = false; clearInterval(i); };
  }, []);
  if (!GATE.on) return <>{children}</>;
  const fs = fastStock(GATE.config, config, stock.ticker);
  // a stock that isn't on the fast lane, or a server that has the lane off (404): the standard box alone
  if (!fs || !health || health.reason === "off") return <>{children}</>;
  const instantOn = !!GATE.config.quoteKey && !!instant?.open && !fallback;
  return (
    <div className="space-y-3">
      {instantOn && <InstantBox key={`i:${fs.ticker}`} stock={fs} config={GATE.config} ack={ack} live={live} onFallback={setFallback} />}
      {fallback && (
        <p className="rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-[12px] text-amber-200" data-testid="sn-stocks-instant-fallback">
          {fallback} {health.open ? "The fast order path below can take it." : "The standard route below can take it."}{" "}
          <button type="button" onClick={() => setFallback(null)} className="underline">Back to instant</button>
        </p>
      )}
      {instantOn ? null : health.open
        ? <FastLane key={fs.ticker} stock={fs} config={GATE.config} ack={ack} live={live} />
        : <p className="rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-[12px] text-mut" data-testid="sn-stocks-fast-off">{health.text ?? reasonText(health.reason)} The standard route below is open.</p>}
      <p className="px-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-mut">Standard route</p>
      {children}
    </div>
  );
}
