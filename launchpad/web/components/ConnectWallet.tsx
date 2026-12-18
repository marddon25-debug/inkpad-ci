"use client";
// The in-page EVM connect button, now a door into the ONE shared wallet sheet
// (components/wallet/WalletSheet.tsx). Not connected: "Connect wallet", opening the sheet filtered
// to EVM wallets. Connected: the shared account button. One EVM connection covers every EVM chain;
// the write paths switch or add the chain they sign on, at signing time (lib/client/exec.ts).
import { useAccount } from "wagmi";
import { ConnectNetworkButton, WalletButton } from "./wallet/WalletButton";
import { WalletChainNote } from "./wallet/WalletChainNote";
import { useChain } from "./ChainProvider";
import { isWalletChain } from "@/lib/walletChains";

export function ConnectWallet({ fullWidth = false }: { fullWidth?: boolean } = {}) {
  const { isConnected } = useAccount();
  const { chain } = useChain();
  // A chain outside the wallet allowlist (lib/walletChains.ts): the page stays readable, no connect.
  if (!isWalletChain(chain)) return <WalletChainNote className={fullWidth ? "w-full justify-center" : undefined} />;
  if (isConnected) return <WalletButton fullWidth={fullWidth} />;
  return <ConnectNetworkButton network="evm" label="Connect wallet" fullWidth={fullWidth} whenConnected={<WalletButton fullWidth={fullWidth} />} />;
}
