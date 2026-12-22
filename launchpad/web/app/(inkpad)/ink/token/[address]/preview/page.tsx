import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkTokenPage } from "@/components/inkpad/InkTokenPage";
import { inkTokenHead, inkTokenKnown } from "@/lib/inkpad/server/tokenHead";

// The token page as X, Telegram, a search engine and the like read it (next.config.js sends them here by their name): the
// same page, with the token read for this very request. A link is often shared a second after the launch, and X keeps the
// first preview it gets for days, so a kept copy from before the token could be read must never be what it sees.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

type Props = { params: Promise<{ address: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return inkTokenHead((await params).address, 6_000);
}

export default async function InkTokenPreview({ params }: Props) {
  const { address } = await params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) notFound();
  return <InkGate><InkTokenPage address={address} known={await inkTokenKnown(address, 6_000)} /></InkGate>;
}
