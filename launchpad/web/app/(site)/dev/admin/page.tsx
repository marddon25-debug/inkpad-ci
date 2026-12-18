import type { Metadata } from "next";
import Link from "next/link";
import { CHAINS, NEAR_CHAINS, STELLAR_CHAINS, TRON_CHAINS, hasV3, nearLive, stellarLive, tronLive } from "@/lib/chains";
import { STARKNET_LIVE } from "@/lib/starknet/deployments";
import { moveCommunityFeature } from "@/lib/move/communityRewards";
import { adminFamilies } from "@/lib/admin/padAdmin";
import { AdminConsole } from "@/components/admin/AdminConsole";
import { KycReviewTab } from "@/components/admin/KycReviewTab";
import { ListingOrdersTab } from "@/components/admin/ListingOrdersTab";

export const metadata: Metadata = {
  title: "Platform admin",
  description: "Platform owner tools: reassign a launch's creator fee streams, start community mode, lower the platform fee.",
  alternates: { canonical: "/dev/admin" },
  robots: { index: false, follow: false },
};

/** Owner-only console. The gates are decided here, from this build's deployments, so the Move
 *  helpers never reach the client bundle; the page itself only acts for the owner's wallet. */
export default function AdminPage() {
  const evm = CHAINS.filter((c) => c.kind !== "move");
  const families = adminFamilies({
    evm: evm.map((c) => ({ key: c.key, label: c.label, v3: hasV3(c) })),
    starknet: STARKNET_LIVE.length,
    move: CHAINS.filter((c) => c.kind === "move" && c.move).map((c) => ({
      key: c.key, label: c.label, vm: c.move!.vm, mainnet: c.mainnet === true, feature: moveCommunityFeature(c.move),
    })),
    near: NEAR_CHAINS.map((c) => ({ key: c.key, label: c.label, live: nearLive(c), mainnet: c.network === "mainnet" })),
    stellar: STELLAR_CHAINS.map((c) => ({ key: c.key, label: c.label, live: stellarLive(c), mainnet: c.network === "mainnet" })),
    tron: TRON_CHAINS.map((c) => ({ key: c.key, label: c.label, live: tronLive(c), mainnet: c.mainnet })),
  });
  const evmChains = evm.filter((c) => hasV3(c)).map((c) => ({ key: c.key, label: c.label }));
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Link href="/dev/fees" className="glass block p-3 text-sm font-semibold hover:text-acc">Fees waiting: creator, LP and platform fees not claimed yet</Link>
      <Link href="/dev/owner" className="glass block p-3 text-sm font-semibold hover:text-acc">Platform fees: set the app swap fee and launch-bundle fee at runtime</Link>
      <AdminConsole families={families} evmChains={evmChains} />
      {/* KYC applications (self-contained: components/admin/KycReviewTab.tsx). */}
      <KycReviewTab />
      {/* Get listed orders (self-contained: components/admin/ListingOrdersTab.tsx). */}
      <ListingOrdersTab />
    </div>
  );
}
