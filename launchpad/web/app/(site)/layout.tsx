import { Nav, SectionTabs } from "@/components/Nav";
import { BuyTicker } from "@/components/BuyTicker";
import { TrendingBar } from "@/components/TrendingBar";
import { StarkpadTrendingBar } from "@/components/starknet/StarkpadTrendingBar";
import { BigBuyToasts } from "@/components/starknet/BigBuyToasts";
import { SiteFooter } from "@/components/SiteFooter";
import { ReferralCapture } from "@/components/ReferralCapture";
import { BindReferral } from "@/components/BindReferral";
import { MedalDefs } from "@/components/Medal";
import { MedalMotion } from "@/components/MedalMotion";
import { UpdateWatcher } from "@/components/UpdateWatcher";
import { VisitBeacon } from "@/components/VisitBeacon";
import { SearchPalette } from "@/components/SearchPalette";
import { ReferralPill } from "@/components/ReferralPill";
// Loaded after hydration: both render nothing until client data says otherwise.
import { OrderAlerts, AiTradeChat, InstantRunner } from "@/components/LazyOverlays";

/** Every site page: the shared nav, buy ticker and footer around the page. */
export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ReferralCapture />
      <BindReferral />
      {/* logo medallions: the SVG filter once per page, and the one delegated pointer-tilt listener */}
      <MedalDefs />
      <MedalMotion />
      {/* STARKPad pages (/starknet/*, Starknet token pages): STARKPad's top-10 trending ticker at the very top, moving
          (renders nothing elsewhere) */}
      <StarkpadTrendingBar />
      <Nav />
      {/* top 10 trending launches on the current chain, under the nav on every page */}
      <TrendingBar />
      {/* STARKPad pages: a landed $500+ buy of $STARKPAD or a STARKPad launch as a toast, one at a time (nothing elsewhere) */}
      <BigBuyToasts />
      {/* "Earn 20% by referring" on every page, every width: a fixed 32 px line (no layout shift);
          the link, copy and earnings open from it and are read only when opened */}
      <div className="border-b border-white/[0.06] bg-acc/[0.05]"><ReferralPill variant="strip" /></div>
      {/* watched-order triggers: a one-tap "Sign now" banner on every page (renders nothing when off) */}
      <OrderAlerts />
      <InstantRunner />
      <BuyTicker />
      {/* At least one screen tall: the footer starts below the fold, so a page whose data lands after first paint
          never pushes it down inside the viewport (measured 2026-12-07: CLS 0.15-0.29 on the terminal and Bridge). */}
      <main id="main-content" tabIndex={-1} className="mx-auto min-h-[100svh] max-w-7xl px-3 py-5 sm:px-4 sm:py-7">
        {/* the page's section (Launch, DeFi, Tools, Community) as tabs: its sibling pages one tap away */}
        <SectionTabs />
        {children}
      </main>
      <SiteFooter />
      <UpdateWatcher />
      {/* STARKPad hosts only: the site's own visit count for the owner page (no cookie, no third party) */}
      <VisitBeacon />
      {/* ⌘K any-token search, opened from the nav button or Discover */}
      <SearchPalette />
      {/* "Trade by typing": fills the trade tickets, the user signs (renders nothing unless NEXT_PUBLIC_AI_CHAT=1) */}
      <AiTradeChat />
    </>
  );
}
