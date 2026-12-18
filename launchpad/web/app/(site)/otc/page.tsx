// /otc - the multi-chain OTC desk (components/otc): escrowed fixed-price deals in tokens, NFTs, LP
// and vesting positions, plus the risk analyzer.
import type { Metadata } from "next";
import { Suspense } from "react";
import { OtcDesk } from "@/components/otc/OtcDesk";

export const metadata: Metadata = {
  title: "OTC desk",
  description: "Buy and sell tokens, NFTs, LP positions and vesting allocations peer to peer through an escrow with no admin key, with a risk report on every deal.",
};

export default function OtcPage() {
  return (
    <Suspense>
      <OtcDesk />
    </Suspense>
  );
}
