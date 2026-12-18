"use client";
// useWallets(): the one place a page asks "which address do I have on <network>?".
//
//   const w = useWallets();
//   w.solana            -> "7xKX…" | null
//   w.connect("solana") -> opens the shared sheet, filtered to Solana wallets
//   w.disconnect()      -> every network; w.disconnect("sui") -> one
//
// Addresses come from the shared hub (lib/client/wallets/hub.ts). Signing still goes through each
// network's own hook (wagmi, useStarknetWallet, useSolanaWallet, dapp-kit, …), which follow the
// same connection.
import { useSyncExternalStore } from "react";
import { getHub, getHubServer, subscribeHub, openWalletSheet, closeWalletSheet, type Conn } from "./hub";
import { disconnectAll, disconnectNet, getGroups, getGroupsServer, subscribeDetected } from "./adapters";
import type { Network } from "./core";

export function useHub() {
  return useSyncExternalStore(subscribeHub, getHub, getHubServer);
}

export function useWalletGroups() {
  return useSyncExternalStore(subscribeDetected, getGroups, getGroupsServer);
}

export interface WalletsApi extends Record<Network, string | null> {
  connections: Partial<Record<Network, Conn>>;
  /** Silent reconnects still running on this page load. */
  restoring: Network[];
  /** Open the sheet; with a network, only wallets covering it are listed. */
  connect: (network?: Network) => void;
  disconnect: (network?: Network) => Promise<void>;
  openAccount: () => void;
  close: () => void;
}

export function useWallets(): WalletsApi {
  const h = useHub();
  const a = (n: Network) => h.conns[n]?.address ?? null;
  return {
    evm: a("evm"), starknet: a("starknet"), solana: a("solana"), sui: a("sui"),
    aptos: a("aptos"), near: a("near"), stellar: a("stellar"), tron: a("tron"),
    connections: h.conns,
    restoring: h.restoring,
    connect: (network) => openWalletSheet({ network: network ?? null, view: "connect" }),
    disconnect: (network) => (network ? disconnectNet(network) : disconnectAll()),
    openAccount: () => openWalletSheet({ view: "account" }),
    close: closeWalletSheet,
  };
}
