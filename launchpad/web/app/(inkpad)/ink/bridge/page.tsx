import type { Metadata } from "next";
import { InkBridge } from "@/components/inkpad/InkBridge";
import { INKPAD } from "@/lib/inkpad/site";
import "../ink-bridge.css";

export const metadata: Metadata = {
  title: "Bridge",
  description: `Move ETH, USDC and other coins to ${INKPAD.chainLabel} from another network, and back out again.`,
};

export default function InkBridgePage() {
  // (the title is the bridge's own, with its History button beside it)
  return <InkBridge />;
}
