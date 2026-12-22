import { inkSiteCard, inkTokenCard } from "@/components/inkpad/inkCard";
import { INKPAD, inkOwnHost } from "@/lib/inkpad/site";
import { inkDrawableLogo } from "@/lib/inkpad/server/cardLogo";
import { ogStats } from "@/lib/ogStats";
import { getTokenLookup } from "@/lib/server/read";
import { CHAINS } from "@/lib/chains";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET /ink/token/<address>/card.png: the token's link-preview card (logo, ticker, price, market cap, as read from the
 *  chain). A token that does not read gets the site's card, so a shared link never previews as a broken image. */
export async function GET(_req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  const host = inkOwnHost();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !CHAINS.some((c) => c.key === INKPAD.chainKey)) return inkSiteCard(host);
  const found = await Promise.race([getTokenLookup(INKPAD.chainKey, address).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 9_000))]);
  const t = found?.token;
  // (a link is often shared a moment after the launch: the stand-in is never kept, so the next look gets the token's card)
  if (!t) return inkSiteCard(host, false);
  // (the pad quotes in wrapped ETH; the site says ETH everywhere)
  const stats = ogStats({ ...t, quoteSymbol: t.quoteSymbol === "WETH" ? "ETH" : t.quoteSymbol });
  return inkTokenCard({ symbol: t.symbol || "TOKEN", name: t.name || "", logo: await inkDrawableLogo(t.logo, 232), stats }, host);
}
