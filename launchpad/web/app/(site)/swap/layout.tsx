import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";

// The page is a client component, so this layout carries its metadata (copy shared with lib/seo/products.ts).
const DESCRIPTION = "Trade any token on Arc through the route that pays the most, across UniPad pools and Arc DEXs. The fee is in the quote before you sign.";

export const metadata: Metadata = {
  title: "Swap on Arc",
  description: DESCRIPTION,
  keywords: ["Arc swap", "Arc DEX", "swap on Arc"],
  alternates: { canonical: "/swap" },
  openGraph: { title: "Swap on Arc", description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/swap" },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
