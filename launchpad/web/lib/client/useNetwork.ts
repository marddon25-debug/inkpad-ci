"use client";
// "You are connected, but to the wrong chain" - surfaced BEFORE a signature is requested.
//
// Every write path already calls `switchChain` imperatively (exec.ts:102, assetBridge.ts:97),
// so a mismatch has always been recoverable. What it was not is VISIBLE: the wallet popped a
// network-switch request in the middle of a swap the user thought they were confirming, and a
// declined switch surfaced as a failed trade rather than as "you are on the wrong network".
// This puts the state in the UI where it can be fixed first, with one click.
import { useCallback, useEffect, useState } from "react";
import { useAccount, useSwitchChain } from "wagmi";
import { getChain } from "@/lib/chains";
import { isWalletChain } from "@/lib/walletChains";
import { ELYSIUM_CHAIN, ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";

export type NetworkState = {
  /** Connected, but the wallet's chain is not the one this page acts on. */
  wrong: boolean;
  /** The wallet's current chain id, when connected. */
  walletChainId?: number;
  targetChainId: number;
  targetLabel: string;
  switching: boolean;
  /** Human-readable reason the last switch attempt did not happen. "" when fine. */
  error: string;
  switchNow: () => Promise<void>;
};

export function useNetwork(chainKey: string): NetworkState {
  const cfg = getChain(chainKey);
  const { isConnected, chainId: walletChainId } = useAccount();
  const { switchChainAsync, isPending } = useSwitchChain();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const target = cfg.chainId;
  // A Sui/Aptos page is not an EVM network: its trades go through that chain's own wallet, and
  // there is no EVM chain to switch an EVM wallet to (the config carries chainId 0).
  // Nor is a chain outside the wallet allowlist (lib/walletChains.ts): no switch/add prompt for it.
  const wrong = cfg.kind !== "move" && isWalletChain(cfg.key) && isConnected && walletChainId !== undefined && walletChainId !== target;

  // Clear a stale error the moment the mismatch resolves - including when the user switches
  // in their wallet rather than through this button.
  useEffect(() => { if (!wrong) setError(""); }, [wrong]);

  const switchNow = useCallback(async () => {
    setError("");
    try {
      // Elysium: added to the wallet first when it does not know it, in any wallet's error shape (wagmi adds on 4902 only)
      if (target === ELYSIUM_CHAIN) { setBusy(true); await ensureElysiumNetwork(); }
      else await switchChainAsync({ chainId: target });
    } catch (e: any) {
      const code = e?.code ?? e?.cause?.code;
      // 4001 is the user declining in their wallet. That is a choice, not a fault, and
      // shouting an error at someone who just said "no" is how an app feels broken.
      if (code === 4001) { setError(""); return; }
      // 4902: the wallet does not know this chain. wagmi asks it to ADD the chain from the
      // config's rpcUrls/nativeCurrency/blockExplorers, so reaching here means that was
      // refused or unsupported - worth naming, because the fix is in the wallet.
      setError(
        code === 4902
          ? `Your wallet does not have ${cfg.label} yet and declined to add it. Add it manually, then retry.`
          : e?.shortMessage || e?.message || `Could not switch to ${cfg.label}.`,
      );
    } finally { setBusy(false); }
  }, [switchChainAsync, target, cfg.label]);

  return { wrong, walletChainId, targetChainId: target, targetLabel: cfg.label, switching: isPending || busy, error, switchNow };
}
