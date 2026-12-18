import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";

// The page is a client component, so this layout carries its metadata (copy shared with lib/seo/products.ts).
const DESCRIPTION = "Look up any UniPad token or liquidity lock and see its amount, unlock date and beneficiary, read from the chain.";

export const metadata: Metadata = {
  title: "Lock lookup: verify a token or LP lock",
  description: DESCRIPTION,
  keywords: ["token lock checker", "LP lock", "liquidity locked", "verify lock"],
  alternates: { canonical: "/lock" },
  openGraph: { title: "Lock lookup: verify a token or LP lock", description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/lock" },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
