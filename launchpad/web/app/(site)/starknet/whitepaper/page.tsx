import type { Metadata } from "next";
import { WhitepaperDoc } from "@/components/whitepaper/WhitepaperDoc";

export const metadata: Metadata = {
  title: { absolute: "Whitepaper · STARKPad" },
  description: "STARKPad's fees, how its launches and curve work, what liquidity is locked forever, and its contract addresses, read from the code.",
  alternates: { canonical: "https://starkpad.fun/launchpad/starknet/whitepaper" },
};

// STARKPad's own copy (starkpad.fun serves only STARKPad paths; /whitepaper redirects here there).
export default function StarkpadWhitepaper() {
  return <WhitepaperDoc scope="starkpad" brand="STARKPad" />;
}
