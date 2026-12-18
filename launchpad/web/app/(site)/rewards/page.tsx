"use client";
import Link from "next/link";
import { Coins, ArrowRight } from "@/components/icons";
import { DaoGate, WrongNetworkBanner } from "@/components/platformDao/shared";
import { RewardsView } from "@/components/platformDao/Rewards";

// One place for a wallet to claim everything the platform DAO owes it: creator and referral
// fees, staking rewards, and per-epoch holder/airdrop rewards - plus its on-chain referral.
export default function Rewards() {
  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <Coins size={18} className="text-acc" />
        <h1 className="page-title">Rewards</h1>
      </div>
      <p className="mb-6 max-w-2xl text-sm text-mut">Your dividends, referral and creator rewards.</p>
      <WrongNetworkBanner />
      <DaoGate fallback={<RewardLinks />}>{(dao) => <RewardsView dao={dao} />}</DaoGate>
    </div>
  );
}

// No platform DAO on this network yet: every reward that IS live, one tap from here.
const LINKS = [
  { href: "/dividends", title: "Holder dividends", body: "Your share of each token's creator tax. Paid hourly, or claim any time." },
  { href: "/referrals", title: "Referral earnings", body: "Earn 20% of the fees paid by everyone you refer. Get your link here." },
  { href: "/portfolio", title: "Creator fees", body: "Fees from tokens you launched. Collect them on each token's page." },
];

function RewardLinks() {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href} className="glass group flex flex-col gap-1 p-4 transition hover:border-acc/40">
          <span className="flex items-center justify-between font-display text-sm font-bold">{l.title}<ArrowRight size={14} className="text-mut transition group-hover:text-acc" /></span>
          <span className="text-[12px] text-mut">{l.body}</span>
        </Link>
      ))}
      <p className="hint sm:col-span-3">Staking rewards open when the UniPad DAO launches.</p>
    </div>
  );
}
