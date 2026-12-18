"use client";
import { useAccount } from "wagmi";
import Link from "next/link";
import { SmartMoneyRail } from "@/components/SmartMoneyRail";
import { WalletLeaderboard } from "@/components/WalletLeaderboard";
import { useChain } from "@/components/ChainProvider";
import { profileHref } from "@/lib/client/profile";

/**
 * /leaderboard - wallet leaderboards + the smart-money rail.
 *
 * The header states the rule the whole page runs on, because a leaderboard that quietly
 * omits people is a misleading leaderboard: performance is ranked only for wallets that
 * signed the PnL opt-in, everyone else is excluded from that board (not anonymised), and
 * the boards say how many that is.
 */
export default function LeaderboardPage() {
  const { cfg } = useChain();
  const { address } = useAccount();

  return (
    <div className="space-y-6">
      <header>
        <h1 className="page-title">
          <span className="text-gradient">Wallets</span> on {cfg.label}
        </h1>
        <p className="hint mt-1">
          Ranked by published track record.{" "}
          {address ? (
            <Link href={profileHref(address)} className="text-acc">
              Publish yours →
            </Link>
          ) : (
            "Connect to publish yours."
          )}
        </p>
      </header>

      <SmartMoneyRail />

      <WalletLeaderboard />
    </div>
  );
}
