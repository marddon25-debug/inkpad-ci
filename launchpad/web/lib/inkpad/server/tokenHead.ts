import "server-only";
import type { Metadata } from "next";
import { withBase } from "@/lib/basePath";
import { CHAINS } from "@/lib/chains";
import { INKPAD, inkOwnHost } from "@/lib/inkpad/site";
import { getTokenLookup } from "@/lib/server/read";
import type { InkKnown } from "@/components/inkpad/InkTokenPage";

/** The token as the chain has it, waiting at most `waitMs`; null when it did not read by then. */
async function read(address: string, waitMs: number) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !CHAINS.some((c) => c.key === INKPAD.chainKey)) return null;
  const found = await Promise.race([getTokenLookup(INKPAD.chainKey, address).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), waitMs))]);
  return found?.token?.symbol ? found.token : null;
}

/** What never changes about a token, for the page's first paint (InkKnown). A page can be kept for a long time, so no price
 *  and no figure is in it. A logo too heavy to be sent along (it is written on the chain, a few KB) is left to the browser. */
export async function inkTokenKnown(address: string, waitMs: number): Promise<InkKnown | null> {
  const t = await read(address, waitMs);
  return t && { address: t.address, name: t.name, symbol: t.symbol, logo: t.logo.length > 12_000 ? "" : t.logo, quote: t.quote, quoteSymbol: t.quoteSymbol };
}

/** A token page's own title, and the picture a shared link shows: the ticker and name read from the chain, and its card
 *  (app/(inkpad)/ink/token/[address]/card.png). Waits at most `waitMs`; a token that did not read by then is "Token". */
export async function inkTokenHead(address: string, waitMs: number): Promise<Metadata> {
  const t = await read(address, waitMs);
  if (!t) return { title: "Token" };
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
