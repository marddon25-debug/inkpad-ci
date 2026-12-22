import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { notFound } from "next/navigation";
import { InkAirdrop } from "@/components/inkpad/InkAirdrop";
import { InkGate } from "@/components/inkpad/InkGate";
import { INKPAD } from "@/lib/inkpad/site";
import { INK_AIRDROP_MAX, inkAirdropAddress } from "@/lib/inkpad/airdrop";

export const metadata: Metadata = {
  title: "Airdrop",
  description: `Send a token to many wallets in one transaction on ${INKPAD.chainLabel}. No fee.`,
};

export default function InkAirdropPage() {
  if (!inkAirdropAddress()) notFound(); // switched off until the airdrop contract is deployed and named in the build
  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <InkPageHead icon="plane" title="Send to many" accent="wallets." chips={[`Up to ${INK_AIRDROP_MAX} wallets`, "Network fee only"]} />
      <InkGate><InkAirdrop /></InkGate>
    </div>
  );
}
