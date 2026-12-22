import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkTokenPage } from "@/components/inkpad/InkTokenPage";
import { withBase } from "@/lib/basePath";
import { CHAINS } from "@/lib/chains";
import { INKPAD, inkOwnHost } from "@/lib/inkpad/site";
import { getToken } from "@/lib/server/read";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** The shared link's own title and picture: the token's ticker and name and its card (./card.png). A crawler waits for
 *  this read (at most 4 s); a visitor's page does not (Next streams it), and the tab keeps the ticker the page itself
 *  read (components/inkpad/InkpadTheme.tsx setInkpadTitle). */
export async function generateMetadata({ params }: { params: Promise<{ address: string }> }): Promise<Metadata> {
  const { address } = await params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !CHAINS.some((c) => c.key === INKPAD.chainKey)) return { title: "Token" };
  const t = await Promise.race([getToken(INKPAD.chainKey, address).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 4_000))]);
  if (!t?.symbol) return { title: "Token" };
  const url = `https://${inkOwnHost()}${withBase(`/ink/token/${t.address}`)}`;
  const title = `$${t.symbol} on ${INKPAD.name}`;
  const description = `${t.name || t.symbol} ($${t.symbol}) on ${INKPAD.chainLabel}: live chart, landed trades, buy and sell.`;
  const image = { url: `${url}/card.png`, width: 1200, height: 630, alt: title };
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, siteName: INKPAD.name, type: "website", images: [image] },
    twitter: { card: "summary_large_image", site: "@INKLauncher_ink", title, description, images: [image.url] },
  };
}

export default async function InkTokenRoute({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  return <InkGate><InkTokenPage address={address} /></InkGate>;
}
