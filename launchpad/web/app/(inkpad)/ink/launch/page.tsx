import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkLaunchForm } from "@/components/inkpad/InkLaunchForm";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "Launch a token",
  description: `Launch a token on ${INKPAD.chainLabel} in one transaction: straight into the token's own pool, trading from the first block.`,
};

export default function InkLaunchPage() {
  return (
    <div className="space-y-6">
      <InkPageHead kicker="Launchpad" title="Launch a" accent="token." />
      <InkGate><InkLaunchForm /></InkGate>
    </div>
  );
}
