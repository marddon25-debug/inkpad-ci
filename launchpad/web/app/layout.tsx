import { EARLY_INPUT_SCRIPT } from "@/lib/client/earlyInput";
import type { Metadata } from "next";
import { DM_Sans, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { ToastProvider } from "@/components/Toast";
import { ChainProvider } from "@/components/ChainProvider";
import { Providers } from "@/components/Providers";
import { BRAND } from "@/lib/format";
import { ThemeProvider } from "@/components/ThemeProvider";
import { UnipadSite } from "@/components/UnipadSite";
import { ElyspadSite } from "@/components/ElyspadSite";
import { starkpadPrepaint, UNIPAD_PREPAINT } from "@/lib/site";
import { BASE_PATH, withBase } from "@/lib/basePath";

// DM Sans is UniPad's typeface (brand guide, "Typography"). Served through next/font rather
// than the .ttf in the brand pack so it is subset, preloaded and self-hosted automatically.
// The guide forbids RETYPING the wordmark - that is why the logo is the supplied outlined SVG
// and this font is only ever used for running text and UI.
// (INK Launcher's copy of this app: its pages use a face of their own, app/(inkpad)/ink/layout.tsx, so these two are
// fetched only when something asks for them, no longer ahead of every page's own files)
const dmSans = DM_Sans({ subsets: ["latin"], variable: "--font-dmsans", display: "swap", preload: false });
// Kept: the brand names no monospace, and columns of figures need tabular digits.
// Its fallback is a SYSTEM MONOSPACE, not next/font's default (Arial at size-adjust 134.59%): a proportional face blown
// up to mono size set "$AMC" 52 px wide against JetBrains Mono's 33 px, so until the font arrived (~4 s on a throttled
// phone) the token header's ticker and chips wrapped to a second line and the whole page jumped 55 px up when it
// landed (CLS 0.145, 2026-11-11). Every monospace advances ~0.6 em like JetBrains Mono: the swap no longer moves text.
const jetBrainsMono = JetBrains_Mono({
  subsets: ["latin"], variable: "--font-jetbrains", display: "swap", preload: false,
  adjustFontFallback: false, fallback: ["ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "Liberation Mono", "monospace"],
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://0xvault.dev/launchpad"),
  // Child pages set a short title ("Token bundler") and read "Token bundler | UniPad"; pages that carry their own
  // brand (STARKPad, the UniPad hub, Starknet token pages) use title.absolute.
  title: { default: `${BRAND} - fair-launch token launchpad`, template: `%s | ${BRAND}` },
  // "LP locked forever" was the claim here, and it is not one this platform can make: a
  // locked position is held by the platform and released by it. Burn is the only wording
  // that survives contact with the contracts, and this string ends up in search results and
  // link previews, where nobody is around to add the caveat.
  description: "Launch a token, open its market and prove the liquidity outcome in one transparent onchain flow.",
  openGraph: {
    title: `${BRAND} - onchain launch infrastructure`,
    description: "Launch a token, open its market and prove the liquidity outcome in one transparent onchain flow.",
    type: "website",
    siteName: BRAND,
    // The default card for every page without its own (token pages draw theirs: opengraph-image.tsx).
    images: [{ url: "/unipad-og.png", width: 1200, height: 630, alt: `${BRAND}: every chain, one launchpad` }],
  },
  twitter: { card: "summary_large_image", images: ["/unipad-og.png"] },
  // Next does not prefix metadata icon URLs with basePath: without withBase these 404 at the domain root.
  icons: { icon: [{ url: withBase("/favicon.svg"), type: "image/svg+xml" }, { url: withBase("/favicon-32.png"), sizes: "32x32" }], shortcut: withBase("/favicon.ico"), apple: withBase("/apple-touch-icon.png") },
};

/** The site-wide look (app/globals.css "MODERN look"): "modern" by default; NEXT_PUBLIC_LOOK=3d restores the 3D one. */
const LOOK = process.env.NEXT_PUBLIC_LOOK === "3d" ? "3d" : "modern";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // data-theme is set HERE, on the server, so the very first paint is already UniPad rather
    // than a flash of whatever :root happens to hold. It must stay in step with DEFAULT_THEME
    // in components/ThemeProvider.tsx; it is written out literally because that module is a
    // client boundary and this one is not.
    // suppressHydrationWarning: route themes (STARKPad's data-snpad) are set on <html> by a
    // pre-paint script so the page never flashes the wrong colours; it only silences <html>'s own attributes.
    <html lang="en" data-site="unipad" data-theme="classic" data-look={LOOK} data-scroll-behavior="smooth" className={`${dmSans.variable} ${jetBrainsMono.variable}`} suppressHydrationWarning>
      <body className="min-h-screen">
        {/* unipad.family: UniPad's mark, name and palette from the first paint (CSS keys off data-site). */}
        <script dangerouslySetInnerHTML={{ __html: UNIPAD_PREPAINT }} />
        {/* starkpad.fun (and STARKPad pages anywhere): STARKPad's palette from the first paint, never UniPad's. */}
        <script dangerouslySetInnerHTML={{ __html: starkpadPrepaint(BASE_PATH) }} />
        {/* Typing / taps before hydration are recorded and replayed after it (lib/client/earlyInput.ts). */}
        <script dangerouslySetInnerHTML={{ __html: EARLY_INPUT_SCRIPT }} />
        <UnipadSite />
        <ElyspadSite />
        <a href="#main-content" className="skip-link">Skip to content</a>
        <div className="bg-aurora" />
        <div className="bg-mesh" />
        <div className="bg-grain" />
        <Providers>
          <ChainProvider>
            <ThemeProvider>
              <ToastProvider>
                {/* The sites' own chrome (nav, ticker, footer) lives in app/(site)/layout.tsx. */}
                {children}
              </ToastProvider>
            </ThemeProvider>
          </ChainProvider>
        </Providers>
      </body>
    </html>
  );
}
