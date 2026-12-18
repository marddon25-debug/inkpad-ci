import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkLaunchForm } from "@/components/inkpad/InkLaunchForm";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "Launch a token",
  description: `Launch a token on ${INKPAD.chainLabel} in one transaction: a bonding curve from the first block, liquidity locked at graduation.`,
};

export default function InkLaunchPage() {
  return (
    <div className="space-y-6">
      <div className="max-w-2xl">
        <h1 className="font-display text-[32px] font-bold leading-[1.05] tracking-tight text-fg sm:text-[44px]">Launch a token</h1>
        <p className="mt-2 text-[14px] leading-relaxed text-mut">One transaction on {INKPAD.chainLabel} creates the token and opens its market. Nothing is sent until you confirm it in your wallet.</p>
      </div>
      <InkGate><InkLaunchForm /></InkGate>
    </div>
  );
}
