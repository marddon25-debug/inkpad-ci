import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkBridge } from "@/components/inkpad/InkBridge";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "Bridge",
  description: `Move ETH or USDC to ${INKPAD.chainLabel} from another chain, and back out again.`,
};

export default function InkBridgePage() {
  return <div className="space-y-6"><InkPageHead kicker="Bridge" title="Bring ETH to" accent="Ink." className="mx-auto max-w-lg" /><InkBridge /></div>;
}
