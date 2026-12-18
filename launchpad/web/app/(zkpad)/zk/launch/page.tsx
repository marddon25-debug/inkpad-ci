import type { Metadata } from "next";
import { ZkGate } from "@/components/zkpad/ZkGate";
import { ZkLaunchForm } from "@/components/zkpad/ZkLaunchForm";
import { ZKPAD } from "@/lib/zkpad/site";

export const metadata: Metadata = {
  title: "Launch a token",
  description: `Launch a token on ${ZKPAD.chainLabel} in one transaction: a bonding curve from the first block, liquidity locked at graduation.`,
};

export default function ZkLaunchPage() {
  return (
    <div className="space-y-6">
      <div className="max-w-2xl">
        <h1 className="font-display text-[26px] font-bold leading-tight tracking-tight text-fg sm:text-[32px]">Launch a token</h1>
        <p className="mt-2 text-[14px] leading-relaxed text-mut">One transaction on {ZKPAD.chainLabel} creates the token and opens its market. Nothing is sent until you confirm it in your wallet.</p>
      </div>
      <ZkGate><ZkLaunchForm /></ZkGate>
    </div>
  );
}
