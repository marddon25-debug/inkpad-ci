"use client";

// The token page's dividend claim-window disclosure. Launches whose dividend vault is ArcSplitVaultExpiry (the
// 90-day launcher, from 2026-10-24) have a public `CLAIM_WINDOW()`: a holder's dividends left unclaimed that long
// after their last claim (or first holding) may be swept to the platform fee wallet. Read live from the token's own
// vault (its `treasury()`); renders nothing for launches without the rule, so older tokens never show it.
import { useEffect, useState } from "react";
import { createPublicClient, getAddress, http, parseAbi } from "viem";
import { Info } from "@/components/icons";

// Blockdaemon: rpc.mainnet.arc.io answers 429 to browsers (2026-10-24).
const RPC = "https://rpc.blockdaemon.mainnet.arc.io";
const ABI = parseAbi(["function treasury() view returns (address)", "function CLAIM_WINDOW() view returns (uint64)"]);

export function DividendExpiryDisclosure({ token }: { token: string }) {
  const [days, setDays] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const pub = createPublicClient({ transport: http(RPC) });
    (async () => {
      try {
        const vault = await pub.readContract({ address: getAddress(token), abi: ABI, functionName: "treasury" });
        const w = await pub.readContract({ address: vault, abi: ABI, functionName: "CLAIM_WINDOW" });
        if (live && w > 0n) setDays(Math.round(Number(w) / 86_400));
      } catch { /* no claim window on this launch */ }
    })();
    return () => { live = false; };
  }, [token]);

  if (!days) return null;
  return (
    <div className="glass flex items-start gap-3 px-3.5 py-3 text-[12px]">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-white/[0.06] text-mut"><Info size={13} /></span>
      <div className="leading-snug">
        <div className="font-semibold text-fg">Claim dividends within {days} days</div>
        <div className="text-mut">Holder dividends left unclaimed for {days} days after your last claim (or after you first hold) can be sent to the platform wallet. Any claim restarts the {days} days.</div>
      </div>
    </div>
  );
}
