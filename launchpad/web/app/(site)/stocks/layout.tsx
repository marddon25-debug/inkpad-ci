import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";

// The page is a client component, so this layout carries its metadata (copy shared with lib/seo/products.ts).
// No canonical here: child routes (/stocks/tokens, /stocks/<chain>/<address>) inherit this layout"s metadata.
const DESCRIPTION = "Buy and sell tokenized US stocks with USDC on Arc, each Uni stock backed one-to-one by a Robinhood Stock Token. Issuers exclude US persons.";

export const metadata: Metadata = {
  title: "Uni stocks: tokenized US stocks on Arc",
  description: DESCRIPTION,
  keywords: ["tokenized stocks", "stock tokens", "Robinhood stock tokens", "buy stocks with USDC"],
  openGraph: { title: "Uni stocks: tokenized US stocks on Arc", description: DESCRIPTION, type: "website", images: OG_IMAGES },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
