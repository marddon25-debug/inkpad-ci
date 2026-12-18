import type { Metadata, Viewport } from "next";
import { withBase } from "@/lib/basePath";
import { StarkpadTheme } from "@/components/starknet/StarkpadTheme";
import { EarlyFetch } from "@/components/EarlyFetch";
import { BrandProvider } from "@/components/starknet/brand";
import { StarkpadTokenBlock } from "@/components/starknet/StarkpadTokenBlock";
import { OwnerBigBuys } from "@/components/owner/OwnerBigBuys";
import { LinkedStarknetAuto } from "@/components/starknet/LinkedStarknet";
import { STARKPAD_JSONLD, STARKPAD_TG, STARKPAD_TOKEN, STARKPAD_X } from "@/lib/starknet/starkpadToken";

export const metadata: Metadata = {
  // STARKPad's own name and mark (the root layout's are UniPad's): absolute, so no "| UniPad".
  title: { absolute: "STARKPad - launch, trade and bridge on Starknet" },
  icons: {
    icon: [{ url: withBase("/starkpad-icon.svg"), type: "image/svg+xml" }, { url: withBase("/starkpad-32.png"), sizes: "32x32", type: "image/png" }],
    shortcut: withBase("/starkpad-32.png"),
    apple: [{ url: withBase("/starkpad-180.png"), sizes: "180x180" }],
  },
  description: "STARKPad: one-transaction Starknet launches with liquidity locked forever, best-price swaps, and bridging any token in or out across 70+ chains at the lowest fee.",
  // (absolute: a relative one resolves against metadataBase, 0xvault.dev)
  alternates: { canonical: "https://starkpad.fun/launchpad/starknet" },
  // Link previews: STARKPad's own (the root layout's are UniPad's).
  openGraph: {
    title: "STARKPad - launch, trade and bridge on Starknet",
    description: "One-transaction Starknet launches with liquidity locked forever, best-price swaps, and bridging any token in or out.",
    siteName: "STARKPad",
    type: "website",
    images: [{ url: "https://starkpad.fun/launchpad/starkpad-512.png", width: 512, height: 512, alt: "STARKPad" }],
  },
  // the token's facts for crawlers and listing reviewers (CoinGecko / GeckoTerminal look for the contract + socials)
  other: { "token:symbol": "STARKPAD", "token:chain": "starknet", "token:contract": STARKPAD_TOKEN, "token:x": STARKPAD_X, "token:telegram": STARKPAD_TG },
  twitter: { card: "summary", site: "@STARKPad_STRK", title: "STARKPad - launch, trade and bridge on Starknet", description: "One-transaction Starknet launches, best-price swaps, bridging from any chain.", images: ["https://starkpad.fun/launchpad/starkpad-512.png"] },
};

export const viewport: Viewport = { themeColor: "#0c0c4f" };

export default function StarknetLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {/* Before first paint, so the page never flashes UniPad's colours. */}
      <script dangerouslySetInnerHTML={{ __html: "document.documentElement.setAttribute('data-snpad','')" }} />
      {/* The board starts loading with the HTML (the same URL useBoard polls). */}
      <EarlyFetch match="/starknet/?$" build='return["/api/starknet/launches?live=1&r=0"]' />
      <StarkpadTheme />
      {/* wide-screen marker: globals.css widens the site containers on /starknet pages from 1440 px up */}
      <span hidden data-sp-wide />
      <BrandProvider value="STARKPad">{children}</BrandProvider>
      {/* renders nothing unless the platform's Starknet account is connected */}
      <OwnerBigBuys />
      {/* linked Starknet wallets: does nothing unless NEXT_PUBLIC_STARKNET_LINKED_WALLET=1 or this browser opted in to test */}
      <LinkedStarknetAuto />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(STARKPAD_JSONLD) }} />
      <footer className="mx-auto mb-6 mt-2 flex max-w-6xl justify-center px-4" data-starkpad-footer><StarkpadTokenBlock /></footer>
    </>
  );
}
