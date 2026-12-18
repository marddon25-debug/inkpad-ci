"use client";

// The token page's LP disclosure for Arc v4 launches: the launch liquidity is locked in the venue
// until `unlockTimeOf(token)`, and after that only the platform can release it - to the platform
// fee wallet (PadV4Venue.unlockLiquidity). Read live from whichever venue holds this token's
// position; renders nothing when no venue reports one.
import { useEffect, useState } from "react";
import { createPublicClient, getAddress, http, type Address } from "viem";
import { Lock } from "@/components/icons";

// Blockdaemon: rpc.mainnet.arc.io answers 429 to browsers (2026-10-24).
const RPC = "https://rpc.blockdaemon.mainnet.arc.io";
// PadV4Venue of the dyn-fee launcher (0x99c0…), the anti-snipe launcher (0x39A8…) and the 90-day one (0x9D8d…).
const VENUES: Address[] = [
  getAddress("0x5acC37E70b1eBbc567260470d3762960703323a5"),
  getAddress("0x6Cc0342c8596d274455207a49b66607f59915954"),
  getAddress("0xC62ba16611827602679933aCeFFd491599a5669c"), // venue of the 90-day launcher 0x9D8d…
];
const ABI = [{ type: "function", name: "unlockTimeOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint64" }] }] as const;

export function LpLockDisclosure({ token }: { token: string }) {
  const [until, setUntil] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const pub = createPublicClient({ transport: http(RPC) });
    (async () => {
      for (const v of VENUES) {
        try {
          const t = Number(await pub.readContract({ address: v, abi: ABI, functionName: "unlockTimeOf", args: [getAddress(token)] }));
          if (t > 0) { if (live) setUntil(t); return; }
        } catch { /* not this venue */ }
      }
    })();
    return () => { live = false; };
  }, [token]);

  if (!until) return null;
  const date = new Date(until * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  const locked = until * 1000 > Date.now();
  return (
    <div className="glass flex items-start gap-3 px-3.5 py-3 text-[12px]">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-up/10 text-up"><Lock size={13} /></span>
      <div className="leading-snug">
        <div className="font-semibold text-fg">{locked ? `Liquidity locked until ${date}` : `Liquidity lock ended ${date}`}</div>
        <div className="text-mut">No one can withdraw it before then; after, only the platform can.</div>
      </div>
    </div>
  );
}
