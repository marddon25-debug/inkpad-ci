import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkWalletMaker } from "@/components/inkpad/InkWalletMaker";

/** New wallets for the airdrop of a launch, for INK Launcher's own wallet. In no menu: the launch form leads here, for that wallet. */
export const metadata: Metadata = { title: "New wallets", robots: { index: false, follow: false } };

export default function InkWalletsPage() {
  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <InkPageHead icon="key" title="New wallets" accent="with keys." chips={["Made in your browser", "Only you get the keys"]} />
      <InkGate><InkWalletMaker /></InkGate>
    </div>
  );
}
