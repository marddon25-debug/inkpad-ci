"use client";
// The connected Starknet wallet's address, for the terminal's "Mine" trades filter. Loaded only on a Starknet token
// page (next/dynamic), where the swap box already brings this wallet module: no extra download.
// It is also where the wallet's pay-with balances are first asked for (2026-12-09: the balance shows at once).
import { useEffect } from "react";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { useSnFastBalances } from "@/lib/client/snFastBalance";

// The swap box's code starts downloading with this (the page top), beside the token's data, not after it.
if (typeof window !== "undefined") void import("./SwapBox").catch(() => {});

export function WalletProbe({ onAddress, token }: { onAddress: (a: string) => void; /** the page's token: read with the pay-with balances */ token?: string }) {
  const { address } = useStarknetWallet();
  // The pay-with balances are asked for the moment the wallet's address is known. This mounts with the page; the swap
  // box mounts only once the token's data, its check and its own code are in, and then joins this same read.
  useSnFastBalances(address || null, [token]);
  useEffect(() => onAddress(address), [address, onAddress]);
  return null;
}
