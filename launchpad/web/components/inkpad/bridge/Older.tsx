"use client";
// What the site's earlier bridge remembers: transfers under way (this browser's and the connected wallet's) and the whole list.
// A USDC transfer by Circle is finished here too, for a browser that has one. Shared parts, loaded only when somebody looks.
import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { BridgeHistory } from "@/components/BridgeHistory";
import { PendingTransfers } from "@/components/bridge/PendingTransfers";
import { useBridgeWatcher } from "@/lib/client/bridgeWatcher";
import { loadTransfers } from "@/lib/client/cctpBridge";
import { part } from "@/lib/inkpad/parts";

const CircleTransfers = dynamic(() => part(() => import("@/components/ArcBridge")).then((m) => m.ArcBridge), { ssr: false });

export function Older() {
  useBridgeWatcher(); // follows them to their end while this is open
  const [circle, setCircle] = useState(false);
  useEffect(() => { try { setCircle(loadTransfers().length > 0); } catch { /* a browser that keeps nothing */ } }, []);
  return <div className="ib-stack" data-ink-bridge-elder><PendingTransfers /><BridgeHistory />{circle ? <CircleTransfers view="resume" /> : null}</div>;
}
