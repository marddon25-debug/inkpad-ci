import type { Metadata } from "next";
import { connection } from "next/server";
import { OG_IMAGES } from "@/lib/seo/jsonld";

// The page is a client component, so this layout carries its metadata (overrides /swap's "Swap on Arc").
const DESCRIPTION = "Swap any Elysium token for HYPE or any other, across every Elysium launchpad's pools, with instant quotes and your swap history.";

export const metadata: Metadata = {
  title: "Swap on Elysium",
  description: DESCRIPTION,
  keywords: ["Elysium swap", "HYPE swap", "swap on Elysium"],
  alternates: { canonical: "/swap/elysium" },
  openGraph: { title: "Swap on Elysium", description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/swap/elysium" },
};

// Rendered per request (connection()): the page reads ?chain / ?token with useSearchParams, which in a PRERENDERED route
// bails out to the client, so the server sent an empty page and the swap card appeared only after all the JS ran (5.1 s on a
// throttled phone, 2026-11-11). Dynamic, the page's first screen is in the HTML (node_modules/next/dist/docs/01-app/
// 03-api-reference/04-functions/use-search-params.md, "Dynamic Rendering").
export default async function Layout({ children }: { children: React.ReactNode }) {
  await connection();
  return children;
}
