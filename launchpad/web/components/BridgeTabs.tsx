"use client";
// The bridge page's two tabs: "Bridge" (the swap flow) and "History" (past/in-flight transfers).
// The transfer tracker lives only here now, out of the main bridge flow - ArcBridge renders its
// CCTP transfer list + "track a burn by hash" resume in its `view="history"` mode, and keeps
// polling so a pending mint still updates while this tab is open.
import { useState } from "react";
import { Bolt } from "@/components/icons";
import { UnifiedBridge } from "@/components/UnifiedBridge";
import { ArcBridge } from "@/components/ArcBridge";
import { BridgeHistory } from "@/components/BridgeHistory";
import { useBridgeWatcher } from "@/lib/client/bridgeWatcher";
import { PendingTransfers } from "@/components/bridge/PendingTransfers";

type Tab = "bridge" | "history";

export function BridgeTabs() {
  const [tab, setTab] = useState<Tab>("bridge");
  // Every sent Relay / LI.FI transfer is followed to a final state while this page is open.
  useBridgeWatcher();
  return (
    <div className="space-y-3">
      {/* (the referral card is gone from here, owner 2026-11-01 "no distractions": the strip under the nav on every
          page and /referrals carry the link and the earnings) */}
      {/* Title row: the page is one card; History is a toggle beside the title, not a tab bar. */}
      <div className="flex items-center gap-2">
        <Bolt size={18} className="text-acc" />
        <h1 className="font-display text-2xl font-extrabold">{tab === "bridge" ? "Bridge" : "History"}</h1>
        <button type="button" onClick={() => setTab(tab === "bridge" ? "history" : "bridge")} aria-pressed={tab === "history"}
          className="tap ml-auto rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-1.5 text-[12px] font-semibold text-mut transition hover:border-acc/40 hover:text-fg">
          {tab === "bridge" ? "History" : "← Bridge"}
        </button>
      </div>
      {tab === "bridge" ? (
        <>
          {/* Unfinished transfers of the connected wallet (any device, any engine), above the card. */}
          <PendingTransfers onOpenHistory={() => setTab("history")} />
          <UnifiedBridge />
        </>
      ) : (
        <div className="space-y-3">
          {/* The whole history (every engine), then the CCTP "track a burn by hash" recovery tool.
              The mounted ArcBridge keeps CCTP transfers polling so their status stays current here. */}
          <BridgeHistory />
          <ArcBridge view="resume" />
        </div>
      )}
    </div>
  );
}
