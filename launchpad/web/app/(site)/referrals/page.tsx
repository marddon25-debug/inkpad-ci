"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { Skeleton } from "@/components/ui";
import { Users, Copy, Check, Bolt } from "@/components/icons";
import { referralLink, fetchReferralStats, type ReferralStats } from "@/lib/client/referral";
import { isFeeOwner } from "@/lib/platformFees";
import { ReferralWithdraw } from "@/components/ReferralWithdraw";
import { REFERRAL_HOW, REFERRAL_MIN_PAYOUT_USD, referralOwedUsd, referralPayable } from "@/lib/bridge/fee";
import { withBase } from "@/lib/basePath";
import { REFERRAL_PRODUCTS } from "@/components/ReferralPill";
import { fmtCompact, shortAddr } from "@/lib/format";

export default function Referrals() {
  const { address, isConnected } = useAccount();
  const [stats, setStats] = useState<ReferralStats | null>(null);
  const [tradePercent, setTradePercent] = useState(20);
  const [statsErr, setStatsErr] = useState(false); // distinguish a failed fetch from loading
  const [board, setBoard] = useState<{ address: string; referred: number; trades: number }[] | null>(null);
  const [copied, setCopied] = useState(false);
  const link = address ? referralLink(address) : "";
  const isOwner = isFeeOwner(address);

  const load = useCallback(async () => {
    if (!address) return;
    setStatsErr(false);
    const s = await fetchReferralStats(address);
    if (s) setStats(s);
    else { setStats(null); setStatsErr(true); }
  }, [address]);

  useEffect(() => { setStats(null); setStatsErr(false); load(); }, [load]);

  // Public leaderboard + the live trade reward share - independent of the connected wallet.
  useEffect(() => {
    fetch(withBase("/api/referral?top"), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { setBoard(d.leaderboard ?? []); if (typeof d.tradePercent === "number") setTradePercent(d.tradePercent); })
      .catch(() => setBoard([]));
  }, []);

  const copy = () => {
    navigator.clipboard?.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  // What is OWED (bridge 20% + trade 20%, minus anything the owner marked paid), per asset.
  const owedRows = stats ? Object.keys(stats.owed || {}) : [];
  const feeRows = stats ? Object.keys(stats.fees || {}) : [];

  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <Users size={18} className="text-acc" />
        <h1 className="page-title">Referrals</h1>
      </div>
      <p className="mb-3 text-sm text-mut">
        Earn <b className="text-acc">{tradePercent}%</b> of the fees paid by everyone you refer.
      </p>
      <p className="mb-3 -mt-2 text-[12px] text-mut">{REFERRAL_HOW}</p>
      <div className="mb-5 flex flex-wrap gap-1.5 text-[12px]" aria-label="Where the referral share is paid">
        {REFERRAL_PRODUCTS.map((p) => (
          <span key={p.name} className={p.live ? "rounded-full border border-up/30 px-2.5 py-1 text-up" : "rounded-full border border-white/10 px-2.5 py-1 text-mut"}>
            {p.name}: {p.live ? `${tradePercent}% of the fee` : "coming"}
          </span>
        ))}
      </div>

      {!isConnected ? (
        <div className="glass flex flex-col items-center gap-3 p-10 text-center">
          <p className="text-sm text-mut">Connect a wallet to get your link.</p>
          <ConnectWallet />
        </div>
      ) : (
        <div className="grid gap-4">
          {/* referral link */}
          <div className="glass p-4">
            <div className="label mb-1.5">Your referral link</div>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-xl border border-white/[0.08] bg-black/20 px-3 py-2 font-mono text-xs text-fg">{link}</code>
              <button onClick={copy} className="btn-primary px-3 py-2 text-xs">
                {copied ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy</>}
              </button>
            </div>
            <p className="mt-2 text-[11px] text-mut">First-touch - permanent once opened.</p>
          </div>

          {/* self-service withdrawal of earned referral fees (on-chain pool, when live) */}
          <ReferralWithdraw />

          {/* stats */}
          {statsErr ? (
            <div className="glass border-danger/40 p-6 text-center text-sm text-danger">Couldn&rsquo;t load referral stats. <button onClick={load} className="underline">Retry</button></div>
          ) : stats === null ? (
            <div className="grid gap-3 sm:grid-cols-3">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-24 rounded-xl" />)}</div>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="glass p-4">
                  <div className="label">Referred traders</div>
                  <div className="mt-1 font-display text-2xl font-extrabold tabular-nums">{stats.referredCount ?? 0}</div>
                </div>
                <div className="glass p-4">
                  <div className="label">Attributed trades</div>
                  <div className="mt-1 font-display text-2xl font-extrabold tabular-nums">{stats.trades ?? 0}</div>
                </div>
                <div className="glass p-4">
                  <div className="label">Reward share</div>
                  <div className="mt-1 font-display text-2xl font-extrabold tabular-nums text-acc">{tradePercent}%</div>
                </div>
              </div>

              <div className="glass p-4">
                <div className="label mb-2">Owed to you</div>
                {owedRows.length === 0 ? (
                  <p className="text-sm text-mut">Nothing owed yet.</p>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {owedRows.map((sym) => (
                      <div key={sym} className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-black/10 px-3 py-2">
                        <div>
                          <div className="font-mono text-sm font-bold text-acc tabular-nums">{fmtCompact(stats.owed[sym])} {sym}</div>
                          <div className="text-[11px] text-mut">
                            from {fmtCompact(stats.fees?.[sym] || 0)} {sym} fees your referees paid
                            {stats.paid?.[sym] ? ` · ${fmtCompact(stats.paid[sym])} ${sym} already paid` : ""}
                          </div>
                        </div>
                        <Bolt size={16} className="text-mut" />
                      </div>
                    ))}
                  </div>
                )}
                {owedRows.length === 0 && feeRows.length > 0 && (
                  <p className="mt-2 text-[11px] text-mut">All caught up - every fee your referees generated has been paid out.</p>
                )}
                {owedRows.length > 0 && (
                  referralPayable(stats.owed)
                    ? <p className="mt-2 rounded-lg border border-up/30 bg-up/[0.06] px-2.5 py-1.5 text-[11px] text-up">You&apos;ve reached the ${REFERRAL_MIN_PAYOUT_USD} payout minimum - you&apos;re due a payout.</p>
                    : <p className="mt-2 text-[11px] text-mut">Payouts start at ${REFERRAL_MIN_PAYOUT_USD}. Earn about ${Math.max(0, REFERRAL_MIN_PAYOUT_USD - referralOwedUsd(stats.owed)).toLocaleString("en-US", { maximumFractionDigits: 2 })} more to reach it.</p>
                )}
              </div>
            </>
          )}

          <p className="text-[11px] text-mut">Credited from on-chain fees. The platform pays out.</p>

          {isOwner && (
            <Link href="/owner" className="glass flex items-center justify-between gap-2 border-acc/30 p-4 transition hover:border-acc/60">
              <div>
                <div className="text-sm font-semibold text-fg">Owner dashboard →</div>
                <div className="mt-0.5 text-[11px] text-mut">Claim Relay fees, sweep fees to Arc, and manage referral payouts.</div>
              </div>
              <Bolt size={18} className="shrink-0 text-acc" />
            </Link>
          )}
        </div>
      )}

      {board && board.length > 0 && (
        <div className="glass mt-4 p-4">
          <div className="label mb-2">Top referrers</div>
          <div className="grid gap-1.5">
            {board.map((r, i) => (
              <div key={r.address} className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-black/10 px-3 py-2">
                <span className="w-6 shrink-0 text-center font-display text-sm font-bold text-mut">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{shortAddr(r.address)}</span>
                <span className="shrink-0 text-xs text-mut">{r.referred} referred</span>
                <span className="shrink-0 text-xs tabular-nums text-acc">{r.trades} trades</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
