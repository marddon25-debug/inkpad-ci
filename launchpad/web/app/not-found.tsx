import type { Metadata } from "next";
import { GLASS, InkPlain, MILK } from "@/components/inkpad/InkPlain";
import { withBase } from "@/lib/basePath";
import { INKPAD, inkOwnHost } from "@/lib/inkpad/site";

// INK Launcher's copy of the app: an address outside the app's own path (inklauncher.fun/x.y). Every one inside it has INK's own
// page for that (app/(inkpad)/ink/lost); here Next would draw one in the frame, and with the link preview, of another site.
const CARD = `https://${inkOwnHost()}${withBase("/ink/card.png")}`;
export const metadata: Metadata = {
  title: { absolute: `Page not found | ${INKPAD.name}` },
  description: INKPAD.description,
  openGraph: { title: INKPAD.title, description: INKPAD.description, siteName: INKPAD.name, type: "website", images: [{ url: CARD, width: 1200, height: 630, alt: INKPAD.name }] },
  twitter: { card: "summary_large_image", site: "@INKLauncher_ink", title: INKPAD.title, description: INKPAD.description, images: [CARD] },
};

export default function NotFound() {
  return (
    <InkPlain title="Nothing here.">
      <a href={withBase("/ink")} style={MILK}>Discover tokens</a>
      <a href={withBase("/ink/launch")} style={GLASS}>Launch a token</a>
    </InkPlain>
  );
}
