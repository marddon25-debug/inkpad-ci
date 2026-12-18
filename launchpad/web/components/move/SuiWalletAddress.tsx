"use client";
import { useEffect } from "react";
import { useCurrentAccount } from "@mysten/dapp-kit";
import type { SuiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import { SuiConnectList, SuiWalletProviders } from "./SuiTrade";

function Inner({ onAddress }: { onAddress: (a: string) => void }) {
  const account = useCurrentAccount();
  useEffect(() => { if (account?.address) onAddress(account.address); }, [account?.address, onAddress]);
  if (!account) return <SuiConnectList title="Or connect a Sui wallet" />;
  return <p className="text-[11px] text-mut">Showing your connected wallet.</p>;
}

/** Reports the connected Sui wallet's address (read-only: nothing is signed here). */
export function SuiWalletAddress({ lp, onAddress }: { lp: SuiLaunchpadConfig; onAddress: (a: string) => void }) {
  return (
    <SuiWalletProviders lp={lp}>
      <Inner onAddress={onAddress} />
    </SuiWalletProviders>
  );
}
