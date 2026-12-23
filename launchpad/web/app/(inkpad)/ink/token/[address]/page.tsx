import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkTokenPage } from "@/components/inkpad/InkTokenPage";
import { InkEarly } from "@/components/inkpad/InkEarly";
import { inkApi } from "@/components/inkpad/inkChain";
import { withBase } from "@/lib/basePath";
import { inkTokenHead, inkTokenKnown } from "@/lib/inkpad/server/tokenHead";

// The page itself is the same for everybody (its figures are read by the browser), so one copy per token is kept and opens
// at once, with the token's name and logo already in it. Link previews and search engines are sent to ./preview instead (next.config.js), which always reads the token.
export const dynamic = "force-static";
export const revalidate = 300;
export const fetchCache = "force-no-store";

type Props = { params: Promise<{ address: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  // (a short wait: a person's page is not held up for its title, which the page sets itself once the token has read)
  return inkTokenHead((await params).address, 800);
}

export default async function InkTokenRoute({ params }: Props) {
  const { address } = await params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) notFound();
  const known = await inkTokenKnown(address, 800);
  // (a token nobody has named yet may have been launched elsewhere: both are asked, as the page itself does)
  const early = [inkApi.token(address), ...(known ? [inkApi.trades(address), inkApi.market(address)] : [withBase(`/api/ink-market/${address.toLowerCase()}`)])];
  return <InkGate><InkEarly urls={early} /><InkTokenPage address={address} known={known} /></InkGate>;
}
