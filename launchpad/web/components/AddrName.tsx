"use client";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { shortAddr } from "@/lib/format";
import { useArcName } from "@/lib/arcName";

/**
 * Shows a wallet's `.arc` primary name (Arc Name Service, forward-verified) when one exists,
 * else the usual truncated address. Network-aware: resolves where ArcNS is deployed (Arc testnet
 * today; Arc mainnet once ArcNS ships there), otherwise a plain `shortAddr`. Drop-in for
 * `shortAddr(address)`.
 */
export function AddrName({ address, className }: { address: string; className?: string }) {
  const { name, avatar } = useArcName(address, ARC_MAINNET_CHAIN_ID);
  if (!name) return <>{shortAddr(address)}</>;
  return (
    <span className={className} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      {avatar && (
        <img src={avatar} alt="" width={14} height={14} style={{ borderRadius: 999 }} loading="lazy" />
      )}
      {name}
    </span>
  );
}
