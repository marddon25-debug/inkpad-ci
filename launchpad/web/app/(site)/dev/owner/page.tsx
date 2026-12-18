import type { Metadata } from "next";
import { PlatformFeeControls } from "@/components/owner/PlatformFeeControls";
import { ArcSupplyShare } from "@/components/owner/ArcSupplyShare";

export const metadata: Metadata = {
  title: "Platform fees",
  description: "Platform owner: set the platform's own fees (app swap fee, launch-bundle fee) at runtime, and see the on-chain fees read-only.",
  alternates: { canonical: "/dev/owner" },
  robots: { index: false, follow: false },
};

/** Owner-only fee hub. The web-controlled fees are editable by the platform-owner wallet (every
 *  write is signature-verified server-side); the on-chain fees are shown read-only until the new
 *  Arc launcher ships their setters. Pairs with /dev/fees (fees to collect). */
export default function OwnerFeesPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-3">
      <PlatformFeeControls />
      <ArcSupplyShare />
    </div>
  );
}
