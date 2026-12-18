"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { useToast } from "@/components/Toast";
import { Users, Copy, Check } from "@/components/icons";
import { shortAddr } from "@/lib/format";
import { bridgeReferralShareLabel, bridgeReferralBps, bridgeFeeBps, REFERRAL_MIN_PAYOUT_USD } from "@/lib/bridge/fee";
import { bridgeReferralLink, captureRef, fetchReferralStats, getRef, type ReferralStats } from "@/lib/client/referral";

/**
 * The bridge's referral panel.
 *
 * It lives in the unified bridge PAGE, shown for every route (not only the old CCTP tab) - a
 * referral program nobody can find is the same as no referral program.
 *
 * Framing: the referrer earns a SHARE OF THE FEE their referees generate - 20% of the bridge fee
 * (REFERRAL_FEE_SHARE_PCT). It is named as the referrer's EARNINGS, not as a surcharge on the
 * person clicking the link. The percentage is derived from the same live numbers the SERVER
 * credits with (bridgeReferralBps() over bridgeFeeBps()), so the number promised here can never
 * drift from the number actually paid, whatever the operator sets the fee to.
 */
export function BridgeReferral() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [referredBy, setReferredBy] = useState("");
  const [stats, setStats] = useState<ReferralStats | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    captureRef();               // ?ref=<address> → stored first-touch, then stripped from the URL
    setReferredBy(getRef());    // read AFTER capture, so a link followed just now shows up
  }, []);

  useEffect(() => {
    let dead = false;
    if (!address) { setStats(null); return; }
    fetchReferralStats(address).then((r) => { if (!dead) setStats(r); });
    return () => { dead = true; };
  }, [address]);

  const link = useMemo(() => (address ? bridgeReferralLink(address) : ""), [address]);
  const copy = useCallback(() => {
    if (!link) return;
    navigator.clipboard?.writeText(link)
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1_600); toast({ kind: "ok", text: "Referral link copied." }); })
      // No clipboard permission: the link is on screen and selectable, so say that rather than
      // pushing it into a toast the user cannot copy from either.
      .catch(() => toast({ kind: "err", text: "Couldn't copy. Select the link and copy it." }));
  }, [link, toast]);

  const earned = stats?.rewards?.USDC ?? 0;
  // The referrer's cut as a share of the LIVE bridge fee (40 bps / 200 bps = 20% at the current
  // 2% fee), both derived from the fee source of truth - so the number promised here is exactly
  // what the server credits, whatever the operator sets the fee to.
  const share = bridgeReferralShareLabel(bridgeReferralBps(), bridgeFeeBps());

  return (
    // phones: hidden (the site-wide referral strip already offers it, right above the bridge)
    <div className="relative hidden overflow-hidden rounded-xl border border-[#FF4FB0]/45 sm:block bg-gradient-to-br from-[#FF4FB0]/[0.14] via-transparent to-[#5EE9C5]/[0.12] p-3 shadow-[0_0_26px_-8px_rgba(255,79,176,0.45)]">
      <span aria-hidden className="pointer-events-none absolute -right-8 -top-10 h-24 w-24 rounded-full bg-[#FF4FB0]/25 blur-2xl" />
      <div className="relative flex items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-[#FF4FB0] to-[#5EE9C5] text-ink shadow-[0_3px_12px_-2px_rgba(255,79,176,0.6)]"><Users size={16} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-extrabold text-fg">Refer &amp; earn</span>
            <span className="rounded-full bg-gradient-to-r from-[#FF4FB0] to-[#ff7ac6] px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-white shadow-[0_2px_8px_-2px_rgba(255,79,176,0.7)]">{share} of their fees</span>
          </div>
          <div className="mt-0.5 text-[10px] text-mut">You earn {share} of the fee on every bridge the people you refer make. They pay nothing extra. Payouts from ${REFERRAL_MIN_PAYOUT_USD}.</div>
        </div>
      </div>

      {isConnected && address ? (
        <>
          <div className="mt-2.5 flex gap-2">
            <input readOnly value={link} onFocus={(e) => e.currentTarget.select()}
              aria-label="Your bridge referral link"
              className="input flex-1 truncate font-mono text-[11px]" />
            <button onClick={copy} className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#FF4FB0] to-[#ff7ac6] px-3.5 text-[11px] font-bold text-white shadow-[0_2px_10px_-2px_rgba(255,79,176,0.6)] transition hover:brightness-110">
              {copied ? <Check size={12} /> : <Copy size={12} />}{copied ? "Copied" : "Copy link"}
            </button>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-2">
            {([["Referred", stats ? String(stats.referredCount) : "-"],
               ["Bridges", stats ? String(stats.trades) : "-"],
               ["Earned", stats ? `${earned.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC` : "-"]] as const).map(([k, v]) => (
              <div key={k} className="rounded-lg border border-white/[0.07] bg-white/[0.03] px-2 py-1.5 text-center">
                <div className="text-[9px] uppercase tracking-wide text-mut">{k}</div>
                <div className="truncate font-mono text-[11px] font-semibold text-fg">{v}</div>
              </div>
            ))}
          </div>
          <div className="mt-1.5 text-right">
            <Link href="/referrals" className="text-[10px] text-acc hover:underline">All referrals &rarr;</Link>
          </div>
        </>
      ) : (
        <p className="mt-2 text-[11px] text-mut">Connect a wallet to get your link.</p>
      )}

      {referredBy && (
        <p className="mt-2 border-t border-white/[0.07] pt-2 text-[10px] text-mut">
          Referred by <span className="font-mono text-fg">{shortAddr(referredBy as `0x${string}`)}</span>. They earn {share} of the fee on your bridges. You pay the same either way.
        </p>
      )}
    </div>
  );
}
