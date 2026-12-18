"use client";
// The on-chain half of lib/recipientSafety.ts under an address field: a wallet running unknown EIP-7702 code (how
// sweeper-controlled wallets look), a token or pool contract as the recipient, or a known sweeper. The hard blocks
// (published-key wallets, burn addresses) are refused by the form itself; this only adds what needs a chain read.
import { useEffect, useState } from "react";
import { usePublicClient } from "wagmi";
import { checkRecipients, type RecipientReader, type RecipientVerdict } from "@/lib/recipientSafety";
import { shortAddr } from "@/lib/format";

export function RecipientCheck({ addresses, chainId, className = "" }: { addresses: readonly string[]; chainId?: number; className?: string }) {
  const client = usePublicClient(chainId ? { chainId } : undefined);
  const key = addresses.filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a.trim())).map((a) => a.trim().toLowerCase()).slice(0, 200).join(",");
  const [found, setFound] = useState<RecipientVerdict[]>([]);
  useEffect(() => {
    setFound([]);
    if (!client || !key) return;
    let dead = false;
    const t = setTimeout(() => {
      checkRecipients(client as unknown as RecipientReader, key.split(","))
        .then((v) => { if (!dead) setFound(v.filter((x) => x.level !== "ok")); })
        .catch(() => {});
    }, 400);
    return () => { dead = true; clearTimeout(t); };
  }, [client, key]);
  if (!found.length) return null;
  const many = key.split(",").length > 1;
  return (
    <div role="alert" className={`mt-1 space-y-0.5 text-[11px] ${className}`}>
      {found.slice(0, 5).map((v) => (
        <p key={v.address} className={v.level === "block" ? "text-danger" : "text-warn"}>{many ? `${shortAddr(v.address)}: ` : ""}{v.reason}</p>
      ))}
      {found.length > 5 && <p className="text-warn">…and {found.length - 5} more flagged addresses.</p>}
    </div>
  );
}
