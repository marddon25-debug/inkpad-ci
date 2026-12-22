import type { Metadata } from "next";
import { InkBridge } from "@/components/inkpad/InkBridge";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "Bridge",
  description: `Move ETH or USDC to ${INKPAD.chainLabel} from another chain, and back out again.`,
};

export default function InkBridgePage() {
  // (no page title here: the bridge panel carries its own, with its History button beside it)
  return <InkBridge />;
}
