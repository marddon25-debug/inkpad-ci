import type { Metadata } from "next";
import { headers } from "next/headers";
import { isUnipadHost, UNIPAD } from "@/lib/site";
import { isPadHostname } from "@/lib/networks";
import { BRAND } from "@/lib/format";
import { WhitepaperDoc } from "@/components/whitepaper/WhitepaperDoc";

export const metadata: Metadata = {
  title: "Whitepaper",
  description: "Every fee, how launches and graduation work, what liquidity is locked, the networks and the contract addresses, read from the code.",
};

// UniPad and UniPad share this page; the host decides what it covers (UniPad's hosts leave
// Starknet out, as the rest of UniPad does). starkpad.fun is sent to /starknet/whitepaper.
export default async function WhitepaperPage() {
  const h = await headers();
  const host = (h.get("x-forwarded-host") ?? h.get("host") ?? "").split(",")[0].trim().split(":")[0].toLowerCase();
  const unipad = isUnipadHost(host);
  const scope = unipad ? "all" : isPadHostname(host) ? "pad" : "all";
  return <WhitepaperDoc scope={scope} brand={unipad ? UNIPAD.name : BRAND} />;
}
