import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";

// The page is a client component, so this layout carries its metadata (copy shared with lib/seo/products.ts).
const DESCRIPTION = "Launch a token on UniPad with its market open from the first block: name, logo, settings, one signature. Fees are listed in the whitepaper and shown before you sign.";

export const metadata: Metadata = {
  title: "Launch a token",
  description: DESCRIPTION,
  keywords: ["UniPad launchpad", "Arc launchpad", "launch token on Arc", "create token", "USDC launchpad", "fair launch"],
  alternates: { canonical: "/create" },
  openGraph: { title: "Launch a token", description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/create" },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
