"use client";
// Transfers of the site's other ways across that are still under way, followed to their end while this is on the page.
import { PendingTransfers } from "@/components/bridge/PendingTransfers";
import { useBridgeWatcher } from "@/lib/client/bridgeWatcher";

export function OlderOpen({ onHistory }: { onHistory: () => void }) {
  useBridgeWatcher();
  return <PendingTransfers onOpenHistory={onHistory} />;
}
