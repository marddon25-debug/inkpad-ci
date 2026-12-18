"use client";
import { useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { Copy, Check, Users } from "@/components/icons";
import { referralLink } from "@/lib/client/referral";

/** Compact one-row "refer & earn" card (token pages = buyers, create page = deployers): what you
 *  earn, one Copy-link button, and a link to the earnings page. Everyone the user brings earns them
 *  20% of the platform fee those people pay. The ?ref= capture is app-wide (ReferralCapture). */
export function ReferEarn({ context = "buy" }: { context?: "buy" | "launch" }) {
  const { address, isConnected } = useAccount();
  const [copied, setCopied] = useState(false);
  const link = address ? referralLink(address) : "";

  const copy = () => {
    if (!link) return;
    navigator.clipboard?.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  };

  return (
    <div className="glass flex items-center gap-3 px-3.5 py-3">
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-acc/10 text-acc"><Users size={15} /></span>
      <div className="min-w-0 flex-1 leading-tight">
        <div className="text-[13px] font-semibold text-fg">Earn <span className="text-acc">20%</span> of the fees of {context === "launch" ? "every creator" : "every trader"} you refer</div>
        <Link href="/referrals" className="text-[11px] text-mut transition hover:text-acc">Your earnings →</Link>
      </div>
      {isConnected ? (
        <button type="button" onClick={copy} className="btn-primary shrink-0 px-3 py-1.5 text-[12px]" aria-label="Copy your referral link">
          {copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy link</>}
        </button>
      ) : (
        <Link href="/referrals" className="btn-ghost btn-sm shrink-0 px-3 text-[12px]">Get link</Link>
      )}
    </div>
  );
}
