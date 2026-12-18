import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { InkAirdrop } from "@/components/inkpad/InkAirdrop";
import { InkGate } from "@/components/inkpad/InkGate";
import { INKPAD } from "@/lib/inkpad/site";
import { inkAirdropAddress } from "@/lib/inkpad/airdrop";

export const metadata: Metadata = {
  title: "Airdrop",
  description: `Send a token to many wallets in one transaction on ${INKPAD.chainLabel}. No fee.`,
};

export default function InkAirdropPage() {
  if (!inkAirdropAddress()) notFound(); // switched off until the airdrop contract is deployed and named in the build
  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <div>
        <h1 className="font-display text-[26px] font-bold leading-tight tracking-tight text-fg sm:text-[32px]">Airdrop</h1>
        <p className="mt-2 text-[14px] leading-relaxed text-mut">Send a token to many wallets in one transaction. No fee.</p>
      </div>
      <InkGate><InkAirdrop /></InkGate>
    </div>
  );
}
