import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import Link from "next/link";
import { stocksBHost } from "@/components/starknet/stocks/flag";
import { STOCKS_B_ON, STOCKS_B_PREVIEW_ON, gateOffAction, requestHost } from "@/components/starknet/stocks/gate";
import { StocksBOwnerPreview } from "@/components/starknet/stocks/OwnerPreview";
import { StocksBTab } from "@/components/starknet/stocks/StocksB";
import { requestRegion } from "@/lib/server/starknet/stockRouteBGuard";
import { withBase } from "@/lib/basePath";
import { BACKED_WORDING, pageFlagOn } from "@/lib/starknet/stockMintFirst";
import StarknetHome from "../page";

// /starknet/stocks: STARKPad's S- stocks (route B). Behind components/starknet/stocks/gate.ts. While it is off this
// route answers exactly as the path did before it existed: STARKPad's home on starkpad.fun (next.config.js's fallback
// rewrite served it), a 404 anywhere else. (The host decides, so the answer is per request.)
export const dynamic = "force-dynamic";

// STARKStock instant buy: the "locked 1:1" line becomes the backed-within-minutes line only once instant is on for the page
const STOCKS_DESC = pageFlagOn(process.env.NEXT_PUBLIC_STARKNET_STOCKS_MINT_FIRST)
  ? `Buy and sell S- stock tokens on Starknet with USDC in one signature. ${BACKED_WORDING}`
  : "Buy and sell S- stock tokens on Starknet with USDC in one signature. Each one is a real tokenized stock, locked 1:1.";
const STOCKS_CARD = "https://starkpad.fun/launchpad/starkpad/starkstock/starkstock-banner-1500x500.png";

export async function generateMetadata(): Promise<Metadata> {
  if (!STOCKS_B_ON || !stocksBHost(requestHost(await headers()))) return {};
  return {
    title: { absolute: "Stocks on Starknet · STARKPad" },
    description: STOCKS_DESC,
    alternates: { canonical: "https://starkpad.fun/launchpad/starknet/stocks" },
    // owner 2026-12-19: the STARKStock logo for the stocks page (tab icon and share card); the rest of STARKPad keeps its own
    icons: { icon: [{ url: withBase("/starkpad/starkstock/starkstock-favicon.svg"), type: "image/svg+xml" }, { url: withBase("/starkpad/starkstock/starkstock-favicon-32.png"), sizes: "32x32" }], apple: withBase("/starkpad/starkstock/starkstock-favicon-180.png") },
    openGraph: { title: "STARKStock: stocks on Starknet", description: STOCKS_DESC, type: "website", url: "https://starkpad.fun/launchpad/starknet/stocks", siteName: "STARKPad",
      images: [{ url: STOCKS_CARD, width: 1500, height: 500, alt: "STARKStock" }] },
    twitter: { card: "summary_large_image", title: "STARKStock: stocks on Starknet", description: STOCKS_DESC, images: [STOCKS_CARD] },
  };
}

export default async function StarkpadStocks() {
  // on only on starkpad.fun (owner: stocks within starkpad.fun only); any other host answers as before this route existed
  const host = requestHost(await headers());
  if (!STOCKS_B_ON || !stocksBHost(host)) {
    // owner preview (phase A): the same home for everyone; the tab replaces it only for a wallet the server allowlists
    if (STOCKS_B_PREVIEW_ON && stocksBHost(host)) {
      const region = requestRegion(await headers());
      return <StocksBOwnerPreview closed={region.ok ? null : region.reason ?? "Stock trading isn't open to you on STARKPad."}><StarknetHome /></StocksBOwnerPreview>;
    }
    if (gateOffAction(host) === "home") return <StarknetHome />;
    notFound();
  }
  // web audit M8: the region is decided on the server from the request (CF-IPCountry); the API refuses the same caller
  const region = requestRegion(await headers());
  return (
    <div className="mx-auto w-full space-y-3 min-[1400px]:mx-[calc(50%_-_min(1240px,50vw_-_28px))] min-[1400px]:w-auto">
      <nav className="text-[12px] text-mut"><Link href="/starknet" className="hover:text-fg">STARKPad</Link> / Stocks</nav>
      <section className="glass min-w-0 p-2.5 sm:p-4 lg:p-5">
        <StocksBTab closed={region.ok ? null : region.reason ?? "Stock trading isn't open to you on STARKPad."} />
      </section>
    </div>
  );
}
