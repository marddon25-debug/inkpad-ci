"use client";
import { ShieldCheck } from "@/components/icons";
import { DaoGate, WrongNetworkBanner } from "@/components/platformDao/shared";
import { GovernanceView } from "@/components/platformDao/Governance";
import { LearnMore } from "@/components/LearnMore";

// The platform DAO: the on-chain UniPad DAO that owns the pad, the fee split and the treasury.
// Distinct from /dao, which hosts the per-token (off-chain, signature-weighted) governance
// spaces for each launch.
export default function Governance() {
  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <ShieldCheck size={18} className="text-acc" />
        <h1 className="page-title">UniPad DAO</h1>
      </div>
      <p className="mb-6 max-w-2xl text-sm text-mut">
        Stake to vote on fees and earn a share of them. <LearnMore to="dao" />
      </p>
      <WrongNetworkBanner />
      <DaoGate>{(dao) => <GovernanceView dao={dao} />}</DaoGate>
    </div>
  );
}
