import type { Metadata } from "next";
import { connection } from "next/server";
import { OG_IMAGES } from "@/lib/seo/jsonld";

// The page is a client component, so this layout carries its metadata (copy shared with lib/seo/products.ts).
const DESCRIPTION = "Create or import wallets, fund them in one step and buy, sell or sweep a token from all of them at once on Arc, Solana, Base, BNB Chain and more. Keys stay in your browser.";

export const metadata: Metadata = {
  title: "Token bundler: buy and sell from many wallets",
  description: DESCRIPTION,
  keywords: ["token bundler", "Solana bundler", "pump.fun bundler", "multi wallet buy", "bundle buy"],
  alternates: { canonical: "/bundle" },
  openGraph: { title: "Token bundler: buy and sell from many wallets", description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/bundle" },
};

// Rendered per request (connection()): the page reads ?chain / ?token with useSearchParams, which in a PRERENDERED route
// bails out to the client, so the server sent an empty page and the dashboard appeared only after all the JS ran (5.1 s on a
// throttled phone, 2026-11-11). Dynamic, the page's first screen is in the HTML (node_modules/next/dist/docs/01-app/
// 03-api-reference/04-functions/use-search-params.md, "Dynamic Rendering").
export default async function Layout({ children }: { children: React.ReactNode }) {
  await connection();
  return children;
}
