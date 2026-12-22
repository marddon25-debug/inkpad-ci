"use client";
// INK Launcher's Bridge: the app's one bridge (components/BridgeTabs: Circle CCTP / Relay / LI.FI picked per route, every
// fee and the time shown before signing), opened on ETH from Base to ETH on Ink. A link's own ?from= / ?to= still wins.
import { useLayoutEffect, useState } from "react";
import { BridgeTabs } from "@/components/BridgeTabs";
import { INKPAD } from "@/lib/inkpad/site";
import { InkScene } from "./InkStage";
import { InkBars, InkEth } from "./InkBrand";

/** The opening pair: what a visitor most often needs here is ETH on Ink to launch and trade with. */
export const INK_BRIDGE_DEFAULT = { from: "8453:ETH", to: `${INKPAD.chainId}:ETH` } as const;

export function InkBridge() {
  // Before the bridge's own mount effect reads the URL (layout effects run before every passive effect), name the
  // opening pair in the query when the link did not. Then mount the bridge.
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (!q.get("from") && !q.get("to")) {
      q.set("from", INK_BRIDGE_DEFAULT.from);
      q.set("to", INK_BRIDGE_DEFAULT.to);
      window.history.replaceState(window.history.state, "", `${window.location.pathname}?${q.toString()}${window.location.hash}`);
    }
    setReady(true);
  }, []);
  return (
    <div className="mx-auto max-w-lg space-y-3" data-ink-bridge>
      <div className="lq-band" aria-hidden><InkScene name="bridge" eager><InkEth data-pin="from" size={30} className="text-white" /><InkBars data-pin="to" size={38} className="text-white" /></InkScene></div>
      {ready ? <BridgeTabs /> : null}
      {/* What happens when a transfer is not filled (measured 2026-12-19 on Robinhood Chain to Ink: 34 of the last 40
          transfers on the Across route arrived in 1 to 8 seconds; 6 were not filled and were refunded after the route's
          fill deadline, about 2.5 hours). */}
      <p className="px-1 text-[12px] leading-5 text-mut" data-ink-bridge-refund>
        Most transfers arrive in seconds. One that is not filled is refunded to your wallet on the chain you sent from; on some routes that takes about 2.5 hours.
      </p>
    </div>
  );
}
