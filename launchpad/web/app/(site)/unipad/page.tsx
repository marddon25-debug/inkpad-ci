import type { Metadata, Viewport } from "next";
import { withBase } from "@/lib/basePath";
import { UNIPAD } from "@/lib/site";
import { UnipadHub } from "@/components/UnipadHub";
import { JsonLd, organizationLd, websiteLd } from "@/lib/seo/jsonld";

// UniPad's multichain hub: unipad.family/launchpad (next.config.js rewrites that host's home here,
// so the address bar keeps unipad.family/launchpad). Static: no per-request work.
const og = `${UNIPAD.origin}${withBase("/unipad-og.png")}`;

export const metadata: Metadata = {
  // UniPad's own name (the root layout's is UniPad's): absolute, so no "| UniPad".
  title: { absolute: UNIPAD.title },
  description: UNIPAD.description,
  icons: {
    icon: [{ url: withBase("/unipad-icon.svg"), type: "image/svg+xml" }, { url: withBase("/unipad-32.png"), sizes: "32x32", type: "image/png" }],
    shortcut: withBase("/unipad-32.png"),
    apple: [{ url: withBase("/unipad-180.png"), sizes: "180x180" }],
  },
  alternates: { canonical: `${UNIPAD.origin}${withBase("/")}`.replace(/\/$/, "") },
  openGraph: {
    title: UNIPAD.title,
    description: UNIPAD.description,
    siteName: UNIPAD.name,
    url: `${UNIPAD.origin}${withBase("/")}`.replace(/\/$/, ""),
    type: "website",
    images: [{ url: og, width: 1200, height: 630, alt: "UniPad: every chain, one launchpad" }],
  },
  twitter: { card: "summary_large_image", title: UNIPAD.title, description: UNIPAD.description, images: [og] },
};

export const viewport: Viewport = { themeColor: "#0b0920" };

export default function UnipadHome() {
  return (
    <>
      {/* Who UniPad is, for search and AI engines (no visible output). */}
      <JsonLd graph={[organizationLd(), websiteLd()]} />
      <UnipadHub />
    </>
  );
}
