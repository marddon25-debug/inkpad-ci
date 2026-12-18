"use client";
// Disconnects a wallet the owner reported hacked (lib/compromisedWallets.ts) the moment it connects, so no UniPad
// trade, bundle, bridge, claim or launch can be signed from it here, and says why.
import { useEffect, useState } from "react";
import { useAccount, useDisconnect } from "wagmi";
import { isCompromised } from "@/lib/compromisedWallets";
import { useSiteName } from "@/components/starknet/brand";

export function CompromisedGuard() {
  const { address } = useAccount();
  const { disconnect } = useDisconnect();
  const [blocked, setBlocked] = useState<string | null>(null);
  const site = useSiteName();
  useEffect(() => {
    if (!isCompromised(address)) return;
    setBlocked(address!);
    disconnect();
  }, [address, disconnect]);
  if (!blocked) return null;
  return (
    <div role="alert" className="fixed inset-x-3 bottom-3 z-[100] mx-auto max-w-md rounded-xl border border-down/40 bg-bg/95 p-3 text-[13px] shadow-xl backdrop-blur">
      <div className="font-semibold text-down">This wallet is blocked on {site}</div>
      <p className="mt-1 text-mut">{blocked.slice(0, 6)}…{blocked.slice(-4)} was reported hacked, so it was disconnected. Use a new wallet with a new seed phrase.</p>
      <button type="button" className="btn-ghost mt-2 py-1 text-[12px]" onClick={() => setBlocked(null)}>OK</button>
    </div>
  );
}
