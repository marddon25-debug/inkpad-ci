"use client";
// INK Launcher's Bridge: the app's one bridge (components/UnifiedBridge: Circle CCTP / Relay / LI.FI picked per route, every
// fee and the time shown before signing) under INK's own banner, opened on ETH from Base to ETH on Ink. A link's own
// ?from= / ?to= still wins. The same parts as components/BridgeTabs, which has a plain title of its own.
import { useLayoutEffect, useState } from "react";
import { ArcBridge } from "@/components/ArcBridge";
import { BridgeHistory } from "@/components/BridgeHistory";
import { UnifiedBridge } from "@/components/UnifiedBridge";
import { PendingTransfers } from "@/components/bridge/PendingTransfers";
import { ArrowLeft, Refresh } from "@/components/icons";
import { useBridgeWatcher } from "@/lib/client/bridgeWatcher";
import { INKPAD } from "@/lib/inkpad/site";
import { InkPageHead } from "./InkPageHead";

/** The opening pair: what a visitor most often needs here is ETH on Ink to launch and trade with. */
export const INK_BRIDGE_DEFAULT = { from: "8453:ETH", to: `${INKPAD.chainId}:ETH` } as const;

function Panel({ past, onPast }: { past: boolean; onPast: () => void }) {
  // Every sent Relay / LI.FI transfer is followed to a final state while this page is open.
  useBridgeWatcher();
  if (!past) return <div className="space-y-3"><PendingTransfers onOpenHistory={onPast} /><UnifiedBridge /></div>;
  // The whole history (every engine), then the CCTP "track a burn by hash" tool; ArcBridge keeps CCTP transfers current.
  return <div className="space-y-3"><BridgeHistory /><ArcBridge view="resume" /></div>;
}

export function InkBridge() {
  // Before the bridge's own mount effect reads the URL (layout effects run before every passive effect), name the
  // opening pair in the query when the link did not. Then mount the bridge.
  const [ready, setReady] = useState(false);
  const [past, setPast] = useState(false);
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
    <div className="mx-auto max-w-lg space-y-3.5" data-ink-bridge>
      <InkPageHead icon="bridge" title={past ? "Past" : "Bridge"} accent={past ? "transfers." : `to ${INKPAD.chainLabel}.`}>
        <button type="button" onClick={() => setPast((v) => !v)} aria-pressed={past} className="btn-ghost mt-3 min-h-[40px] gap-2 px-4 text-[13.5px]" data-ink-bridge-past>
          {past ? <ArrowLeft aria-hidden size={15} /> : <Refresh aria-hidden size={15} />}{past ? "Bridge" : "History"}
        </button>
      </InkPageHead>
      {ready ? <Panel past={past} onPast={() => setPast(true)} /> : null}
      {/* What happens when a transfer is not filled (measured 2026-12-19 on Robinhood Chain to Ink: 34 of the last 40
          transfers on the Across route arrived in 1 to 8 seconds; 6 were not filled and were refunded after the route's
          fill deadline, about 2.5 hours). */}
      <p className="px-1 text-[12px] leading-5 text-mut" data-ink-bridge-refund>
        Most transfers arrive in seconds. One that is not filled is refunded to your wallet on the chain you sent from; on some routes that takes about 2.5 hours.
      </p>
    </div>
  );
}
