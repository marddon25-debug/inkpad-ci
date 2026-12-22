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
    <div className="space-y-6" data-ink-launch-page>
      <InkPageHead icon="rocket" title="Launch a" accent="token." chips={["1B fixed supply", "Its own pool", "No launch fee"]} />
      <InkGate><InkLaunchForm /></InkGate>
    </div>
  );
}
