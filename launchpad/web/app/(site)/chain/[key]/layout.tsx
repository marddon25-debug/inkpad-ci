import type { Metadata } from "next";
import { headers } from "next/headers";
import { ELYSPAD, UNIPAD, isElyspadHost } from "@/lib/site";
import { withBase } from "@/lib/basePath";

// Elysium's chain page has TWO brands on one backend (owner 2026-11-06): on elysium.unipad.club it is the ElysPad site's
// home (ElysPad's link card, mark and title); on unipad.club it is UniPad's Elysium page (UniPad's card and icons, from
// the root layout). The host decides, read here on the server so crawlers and link previews get the right one.
export async function generateMetadata({ params }: { params: Promise<{ key: string }> }): Promise<Metadata> {
  const { key } = await params;
  if (key !== "elysium-mainnet") return {};
  const host = (await headers()).get("x-forwarded-host") ?? (await headers()).get("host") ?? "";
  if (!isElyspadHost(host)) {
    const url = `${UNIPAD.origin}${withBase("/chain/elysium-mainnet")}`;
    return {
      title: "Elysium: every token, launch and trade with HYPE",
      description: "Launch and trade tokens on Elysium, Kinetiq's Hyperliquid L2, with HYPE as gas: every Elysium launchpad's tokens on UniPad.",
      alternates: { canonical: url },
    };
  }
  const url = `${ELYSPAD.origin}${withBase("/chain/elysium-mainnet")}`;
  const image = `${ELYSPAD.origin}${withBase("/elyspad-og.png")}`;
  return {
    title: ELYSPAD.title,
    description: ELYSPAD.description,
    alternates: { canonical: url },
    openGraph: { title: ELYSPAD.title, description: ELYSPAD.description, url, siteName: ELYSPAD.name, type: "website", images: [{ url: image, width: 1200, height: 630, alt: `${ELYSPAD.name}: ${ELYSPAD.tagline}` }] },
    twitter: { card: "summary_large_image", title: ELYSPAD.title, description: ELYSPAD.description, images: [image] },
    icons: { icon: [{ url: withBase("/elyspad-icon.svg"), type: "image/svg+xml" }, { url: withBase("/elyspad-32.png"), sizes: "32x32" }], apple: withBase("/elyspad-180.png") },
  };
}

export default function ChainLayout({ children }: { children: React.ReactNode }) {
  return children;
}
