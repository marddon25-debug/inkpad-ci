"use client";
import { useEffect } from "react";
import { AptosWalletAdapterProvider, useWallet } from "@aptos-labs/wallet-adapter-react";
import { AptosHubBridge } from "@/components/wallet/AptosHubBridge";
import { NetworkConnectPrompt } from "@/components/wallet/WalletButton";
import { Network } from "@aptos-labs/ts-sdk";

const APTOS_NET: Record<string, Network> = { devnet: Network.DEVNET, testnet: Network.TESTNET, mainnet: Network.MAINNET };

function Inner({ onAddress }: { onAddress: (a: string) => void }) {
  const { account, connected } = useWallet();
  const addr = account?.address ? String(account.address) : "";
  useEffect(() => { if (addr) onAddress(addr); }, [addr, onAddress]);
  if (connected && addr) return <p className="text-[11px] text-mut">Showing your connected wallet.</p>;
  return <NetworkConnectPrompt network="aptos" title="Or connect an Aptos wallet" />;
}

/** Reports the connected Aptos wallet's address (read-only: nothing is signed here). */
export function AptosWalletAddress({ network, onAddress }: { network: string; onAddress: (a: string) => void }) {
  const net = APTOS_NET[network];
  if (!net) return null;
  return (
    <AptosWalletAdapterProvider autoConnect dappConfig={{ network: net }}>
      <AptosHubBridge />
      <Inner onAddress={onAddress} />
    </AptosWalletAdapterProvider>
  );
}
