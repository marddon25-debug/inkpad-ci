// INK Launcher: the Ink launchpad, under /ink. Its own route group on purpose: these pages take nothing from the shared
// site layout (app/(site)/layout.tsx), so no other site's header, ticker, footer or name is on them. The root layout
// (app/layout.tsx) still provides the wallet, the chain list, toasts and the fonts.
import { OrderAlerts } from "@/components/LazyOverlays";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import "./inkpad.css";
import "./ink-motion.css";
import localFont from "next/font/local";
import { InkTicker } from "@/components/inkpad/InkTicker";
import { InkTouch } from "@/components/inkpad/InkStage";
import type { Metadata, Viewport } from "next";
import { withBase } from "@/lib/basePath";
import { BrandProvider } from "@/components/starknet/brand";
import { MedalDefs } from "@/components/Medal";
import { UpdateWatcher } from "@/components/UpdateWatcher";
import { InkpadTheme } from "@/components/inkpad/InkpadTheme";
import { InkEarly } from "@/components/inkpad/InkEarly";
import { InkKeyGuard } from "@/components/inkpad/InkKeyGuard";
import { inkApi } from "@/components/inkpad/inkChain";
import { InkNav } from "@/components/inkpad/InkNav";
import { InkShell } from "@/components/inkpad/InkShell";
import { InkFooter } from "@/components/inkpad/InkFooter";
import { InkScope } from "@/components/inkpad/InkGate";
import { ReferralCapture } from "@/components/ReferralCapture";
import { BindReferral } from "@/components/BindReferral";
import { INKPAD, INKPAD_PREPAINT, inkOwnHost, inkReferralsOn } from "@/lib/inkpad/site";

// Absolute URLs on INK Launcher's own domain once the owner has named it (NEXT_PUBLIC_INKPAD_HOSTS, the one setting). Until
// then the local preview name: never another site's domain, and never relative (that resolves against the root
// layout's metadataBase, which is another site's).
const ORIGIN = `https://${inkOwnHost()}`;
const CARD = `${ORIGIN}${withBase("/ink/card.png")}`;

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
  openGraph: { title: INKPAD.title, description: INKPAD.description, siteName: INKPAD.name, type: "website", images: [{ url: CARD, width: 1200, height: 630, alt: INKPAD.name }] },
  twitter: { card: "summary_large_image", site: "@INKLauncher_ink", title: INKPAD.title, description: INKPAD.description, images: [CARD] },
};

// INK Launcher's one face: Mona Sans, which goes wide for headlines and big figures (font-stretch 125%) and stays narrow for
// text and tables, cut to what these pages write (design/font.py; named Ink Sans, as its licence asks). The first file has the
// letters of every page and comes with it; the others have the rarer ones and are fetched when one is met.
const inkFace = localFont({ src: "./fonts/ink-sans.woff2", variable: "--ink-sans", weight: "400 800", display: "swap", adjustFontFallback: false, declarations: [{ prop: "font-stretch", value: "80% 125%" },
  { prop: "unicode-range", value: "U+0020-007E, U+00A0, U+00A3, U+00A5, U+00A9, U+00AE, U+00B0-00B1, U+00B7, U+00D7, U+00F7, U+2013-2014, U+2018-2019, U+201C-201D, U+2022, U+2026, U+20AC, U+2122, U+2191, U+2193, U+2212" }] });
const inkMore = localFont({ src: "./fonts/ink-sans-more.woff2", variable: "--ink-sans-more", weight: "400 800", display: "swap", preload: false, adjustFontFallback: false, declarations: [{ prop: "font-stretch", value: "80% 125%" },
  { prop: "unicode-range", value: "U+00A1-00A2, U+00A4, U+00A6-00A8, U+00AA-00AC, U+00AF, U+00B2-00B4, U+00B6, U+00B8-00D6, U+00D8-00F6, U+00F8-00FF, U+0102, U+0131, U+0152-0153, U+02C6, U+02DA, U+02DC, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+201A, U+201E, U+2039-203A, U+2044" }] });
const inkExt = localFont({ src: "./fonts/ink-sans-ext.woff2", variable: "--ink-sans-ext", weight: "400 800", display: "swap", preload: false, adjustFontFallback: false, declarations: [{ prop: "font-stretch", value: "80% 125%" },
  { prop: "unicode-range", value: "U+0100-0101, U+0103-0130, U+0132-0137, U+0139-0148, U+014A-014D, U+0150-0151, U+0154-017E, U+0192, U+01A0-01A1, U+01AF-01B0, U+01E6-01E7, U+0218-021B, U+0237, U+02C7, U+02DD, U+1E80-1E85, U+1E9E, U+1EF2-1EF9, U+20A9-20AA, U+20B8-20BA, U+20BF, U+2113" }] });
const inkVn = localFont({ src: "./fonts/ink-sans-vn.woff2", variable: "--ink-sans-vn", weight: "400 800", display: "swap", preload: false, adjustFontFallback: false, declarations: [{ prop: "font-stretch", value: "80% 125%" },
  { prop: "unicode-range", value: "U+1EA0-1EF1" }] });
const FACE = `${inkFace.variable} ${inkMore.variable} ${inkExt.variable} ${inkVn.variable}`;

// (viewport-fit cover: the phone tab bar sits above the home indicator by its own safe-area padding)
export const viewport: Viewport = { themeColor: INKPAD.themeColor, width: "device-width", initialScale: 1, viewportFit: "cover" };

export default function InkpadLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {/* Before first paint, so the page never flashes another site's colours. A fixed literal (lib/inkpad/site.ts). */}
      <script dangerouslySetInnerHTML={{ __html: INKPAD_PREPAINT }} />
      {/* (the price line under the header is on every page) */}
      <InkEarly urls={[inkApi.tokens(), withBase("/api/ink-board")]} />
      <InkpadTheme />
      <MedalDefs />
      {/* ?ref=<address> links: stored first-touch, then bound once the visitor connects (the shared referral program) */}
      {inkReferralsOn() ? <><ReferralCapture /><BindReferral /></> : null}
      <BrandProvider value={INKPAD.name}>
        <InkScope>
          <InkShell className={`ink-shell lq ${FACE}`}>
          {/* (first: what it takes out of a field nothing else on the page gets to see) */}
          <InkKeyGuard />
          <InkTouch />
          <InkNav />
          {/* the live price line: every token with its logo and market cap */}
          <InkTicker />
          {/* at least one screen tall: the footer starts below the fold, so late data never pushes it around */}
          <main id="main-content" tabIndex={-1} className="mx-auto min-h-[100svh] max-w-7xl px-3 py-5 sm:px-4 sm:py-7">{children}</main>
          <InkFooter />
          </InkShell>
          {/* resting orders: tells the visitor when one of theirs has triggered and opens the trade to sign. (With orders switched
              off it has nothing to say, and nobody downloads it.) */}
          {LIVE_ORDERS_ENABLED ? <OrderAlerts /> : null}
        </InkScope>
        <UpdateWatcher />
      </BrandProvider>
    </>
  );
}
