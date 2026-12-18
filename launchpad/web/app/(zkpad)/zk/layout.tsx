// ZKPad: STARKPad's ZKsync Era launchpad, under /zk. Its own route group on purpose: these pages take nothing from
// the shared site layout (app/(site)/layout.tsx), so no other site's header, ticker, footer or name is on them.
// The root layout (app/layout.tsx) still provides the wallet, the chain list, toasts and the fonts.
import "./zkpad.css";
import type { Metadata, Viewport } from "next";
import { withBase } from "@/lib/basePath";
import { BrandProvider } from "@/components/starknet/brand";
import { MedalDefs } from "@/components/Medal";
import { UpdateWatcher } from "@/components/UpdateWatcher";
import { ZkpadTheme } from "@/components/zkpad/ZkpadTheme";
import { ZkNav } from "@/components/zkpad/ZkNav";
import { ZkFooter } from "@/components/zkpad/ZkFooter";
import { ZkScope } from "@/components/zkpad/ZkGate";
import { ZKPAD, ZKPAD_PREPAINT, zkpadHosts } from "@/lib/zkpad/site";
import { STARKPAD_ORIGIN } from "@/lib/site";

// Absolute URLs on ZKPad's own domain once the owner has named it (NEXT_PUBLIC_ZKPAD_HOSTS, the one setting); until
// then on STARKPad's (starkpad.fun serves /zk). Never relative: that resolves against the root layout's metadataBase,
// which is another site's.
const OWN_HOST = zkpadHosts().find((h) => !h.endsWith(".localhost"));
const ORIGIN = OWN_HOST ? `https://${OWN_HOST}` : STARKPAD_ORIGIN;
const CARD = `${ORIGIN}${withBase("/zkpad-512.png")}`;

export const metadata: Metadata = {
  // any other relative metadata URL resolves here too, never against the root layout's base
  metadataBase: new URL(`${ORIGIN}${withBase("/")}`),
  // ZKPad's own name (the root layout's template ends in another site's): "Launch a token | ZKPad".
  title: { default: ZKPAD.title, template: `%s | ${ZKPAD.name}` },
  description: ZKPAD.description,
  // (Next does not prefix metadata icon URLs with basePath.)
  icons: {
    icon: [{ url: withBase("/zkpad-icon.svg"), type: "image/svg+xml" }, { url: withBase("/zkpad-32.png"), sizes: "32x32", type: "image/png" }],
    shortcut: withBase("/zkpad-32.png"),
    apple: [{ url: withBase("/zkpad-180.png"), sizes: "180x180" }],
  },
  // Link previews: ZKPad's own (the root layout's are another site's).
  openGraph: { title: ZKPAD.title, description: ZKPAD.description, siteName: ZKPAD.name, type: "website", images: [{ url: CARD, width: 512, height: 512, alt: ZKPAD.name }] },
  twitter: { card: "summary", title: ZKPAD.title, description: ZKPAD.description, images: [CARD] },
};

export const viewport: Viewport = { themeColor: ZKPAD.themeColor };

export default function ZkpadLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {/* Before first paint, so the page never flashes another site's colours. A fixed literal (lib/zkpad/site.ts). */}
      <script dangerouslySetInnerHTML={{ __html: ZKPAD_PREPAINT }} />
      <ZkpadTheme />
      <MedalDefs />
      <BrandProvider value={ZKPAD.name}>
        <ZkScope>
          <ZkNav />
          {/* at least one screen tall: the footer starts below the fold, so late data never pushes it around */}
          <main id="main-content" tabIndex={-1} className="mx-auto min-h-[100svh] max-w-7xl px-3 py-5 sm:px-4 sm:py-7">{children}</main>
          <ZkFooter />
        </ZkScope>
        <UpdateWatcher />
      </BrandProvider>
    </>
  );
}
