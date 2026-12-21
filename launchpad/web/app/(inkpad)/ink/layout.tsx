// INK Launcher: the Ink launchpad, under /ink. Its own route group on purpose: these pages take nothing from the shared
// site layout (app/(site)/layout.tsx), so no other site's header, ticker, footer or name is on them. The root layout
// (app/layout.tsx) still provides the wallet, the chain list, toasts and the fonts.
import { OrderAlerts } from "@/components/LazyOverlays";
import "./inkpad.css";
import { Instrument_Serif, Unbounded } from "next/font/google";
import { InkTicker } from "@/components/inkpad/InkHome";
import type { Metadata, Viewport } from "next";
import { withBase } from "@/lib/basePath";
import { BrandProvider } from "@/components/starknet/brand";
import { MedalDefs } from "@/components/Medal";
import { UpdateWatcher } from "@/components/UpdateWatcher";
import { InkpadTheme } from "@/components/inkpad/InkpadTheme";
import { InkNav } from "@/components/inkpad/InkNav";
import { InkFooter } from "@/components/inkpad/InkFooter";
import { InkScope } from "@/components/inkpad/InkGate";
import { ReferralCapture } from "@/components/ReferralCapture";
import { BindReferral } from "@/components/BindReferral";
import { INKPAD, INKPAD_PREPAINT, inkpadHosts, inkReferralsOn } from "@/lib/inkpad/site";

// Absolute URLs on INK Launcher's own domain once the owner has named it (NEXT_PUBLIC_INKPAD_HOSTS, the one setting). Until
// then the local preview name: never another site's domain, and never relative (that resolves against the root
// layout's metadataBase, which is another site's).
const OWN_HOST = inkpadHosts().find((h) => !h.endsWith(".localhost")) ?? "inkpad.localhost";
const ORIGIN = `https://${OWN_HOST}`;
const CARD = `${ORIGIN}${withBase("/inkpad-512.png")}`;

export const metadata: Metadata = {
  metadataBase: new URL(`${ORIGIN}${withBase("/")}`),
  // INK Launcher's own name (the root layout's template ends in another site's): "Launch a token | INK Launcher".
  title: { default: INKPAD.title, template: `%s | ${INKPAD.name}` },
  description: INKPAD.description,
  // (Next does not prefix metadata icon URLs with basePath.)
  icons: {
    icon: [{ url: withBase("/inkpad-icon.svg"), type: "image/svg+xml" }, { url: withBase("/inkpad-32.png"), sizes: "32x32", type: "image/png" }],
    shortcut: withBase("/inkpad-32.png"),
    apple: [{ url: withBase("/inkpad-180.png"), sizes: "180x180" }],
  },
  openGraph: { title: INKPAD.title, description: INKPAD.description, siteName: INKPAD.name, type: "website", images: [{ url: CARD, width: 512, height: 512, alt: INKPAD.name }] },
  twitter: { card: "summary", title: INKPAD.title, description: INKPAD.description, images: [CARD] },
};

// INK Launcher's headline faces (2026-12-21 home redesign): a wide display face for titles and an italic serif for
// the accent word. Scoped to these pages through CSS variables (inkpad.css: .ink-h1, .ink-h2, .ink-h3, .ink-serif).
const inkDisplay = Unbounded({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-ink-display", display: "swap" });
const inkSerif = Instrument_Serif({ subsets: ["latin"], weight: "400", style: ["italic"], variable: "--font-ink-serif", display: "swap" });

export const viewport: Viewport = { themeColor: INKPAD.themeColor };

export default function InkpadLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {/* Before first paint, so the page never flashes another site's colours. A fixed literal (lib/inkpad/site.ts). */}
      <script dangerouslySetInnerHTML={{ __html: INKPAD_PREPAINT }} />
      <InkpadTheme />
      {/* the page light: three slow lights and a fine grid, behind everything (decoration, app/(inkpad)/ink/inkpad.css) */}
      <div aria-hidden className="ink-aurora"><span /><span /><span /></div>
      <MedalDefs />
      {/* ?ref=<address> links: stored first-touch, then bound once the visitor connects (the shared referral program) */}
      {inkReferralsOn() ? <><ReferralCapture /><BindReferral /></> : null}
      <BrandProvider value={INKPAD.name}>
        <InkScope>
          <div className={`${inkDisplay.variable} ${inkSerif.variable}`}>
          <InkNav />
          {/* the live price line: every token with its logo and market cap */}
          <InkTicker />
          {/* at least one screen tall: the footer starts below the fold, so late data never pushes it around */}
          <main id="main-content" tabIndex={-1} className="mx-auto min-h-[100svh] max-w-7xl px-3 py-5 sm:px-4 sm:py-7">{children}</main>
          <InkFooter />
          </div>
          {/* resting orders: tells the visitor when one of theirs has triggered and opens the trade to sign */}
          <OrderAlerts />
        </InkScope>
        <UpdateWatcher />
      </BrandProvider>
    </>
  );
}
