"use client";
// INK Launcher's Bridge: the app's one bridge (components/BridgeTabs: Circle CCTP / Relay / LI.FI picked per route, every
// fee and the time shown before signing), opened on ETH from Base to ETH on Ink. A link's own ?from= / ?to= still wins.
import { useLayoutEffect, useState } from "react";
import { BridgeTabs } from "@/components/BridgeTabs";
import { INKPAD } from "@/lib/inkpad/site";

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
      <p className="text-[13px] leading-relaxed text-mut">
        Launches and trades on {INKPAD.name} are paid in ETH on {INKPAD.chainLabel}. Move it in here, or out again later.
      </p>
      {ready ? <BridgeTabs /> : null}
    </div>
  );
}
