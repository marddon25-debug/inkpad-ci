import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";
import { findStock, ISSUERS, STOCK_CHAINS } from "@/lib/stocks";

// The page is a client component, so this layout names the stock in the title, description and canonical URL
// (from the static, on-chain-verified catalog: no network).
export async function generateMetadata({ params }: { params: Promise<{ chain: string; address: string }> }): Promise<Metadata> {
  const { chain, address } = await params;
  const st = findStock(chain, decodeURIComponent(address));
  if (!st) return { robots: { index: false } };
  const title = `${st.name} (${st.symbol}) tokenized stock on ${STOCK_CHAINS[st.chain].label}`;
  const description = `${st.symbol} stock token by ${ISSUERS[st.issuer].label} on ${STOCK_CHAINS[st.chain].label}: live price, chart, issuer facts and trading on UniPad. Issuers exclude US persons.`;
  const url = `/stocks/${st.chain}/${st.address}`;
  return { title: { absolute: `${title} | UniPad` }, description, alternates: { canonical: url }, openGraph: { title, description, type: "website", images: OG_IMAGES, url } };
}

export default function StockLayout({ children }: { children: React.ReactNode }) {
  return children;
}
