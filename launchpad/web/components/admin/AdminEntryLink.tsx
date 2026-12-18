"use client";
/** The /dev entry point to /dev/admin: shown only to the wallet that owns the selected EVM chain's
 *  pad (its locker owner or its pad admin). Two reads, and only once a wallet is connected. */
import { useEffect, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import type { Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { hasV3 } from "@/lib/chains";
import { useChain } from "@/components/ChainProvider";

const ownerAbi = [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const adminAbi = [{ type: "function", name: "admin", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;

export function AdminEntryLink() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const [owner, setOwner] = useState(false);

  useEffect(() => {
    let live = true;
    setOwner(false);
    if (!address || cfg.kind === "move" || !hasV3(cfg)) return;
    const me = address.toLowerCase();
    void Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: cfg.contracts.locker as Address, abi: ownerAbi, functionName: "owner" }).catch(() => ""),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: cfg.contracts.launchpad as Address, abi: adminAbi, functionName: "admin" }).catch(() => ""),
    ]).then(([o, a]) => {
      if (live) setOwner(String(o).toLowerCase() === me || String(a).toLowerCase() === me);
    });
    return () => { live = false; };
  }, [address, cfg]);

  if (!owner) return null;
  return (
    <div className="flex justify-end">
      <Link href="/dev/admin" className="text-sm font-medium text-acc hover:underline">Platform admin →</Link>
    </div>
  );
}
