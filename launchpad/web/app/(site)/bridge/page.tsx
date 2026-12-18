"use client";
import { BridgeTabs } from "@/components/BridgeTabs";

// ONE global bridge. From (any chain + token) -> To (any chain + token), an amount, and it
// works - the engine (Circle CCTP / Relay / LI.FI) is chosen automatically. The title row and the
// History toggle live in BridgeTabs. See components/UnifiedBridge.tsx and lib/bridge/route.ts.
export default function BridgePage() {
  return (
    <div className="mx-auto max-w-lg">
      <BridgeTabs />
    </div>
  );
}
