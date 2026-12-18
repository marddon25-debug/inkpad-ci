import { connection } from "next/server";
import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";
import { BRAND } from "@/lib/format";

// The page is a client component, so this layout carries its metadata. Every claim is one the code keeps:
// Circle CCTP between 23 chains (Solana, Arc + the Circle EVM chains), plain transfers within one chain, keys only in
// the visitor's browser, and the 1% cross-chain fee named before anyone signs.
const DESCRIPTION = "Free no-code crypto tools on 32 chains: multisender (bulk send USDC, coin or any token, within one chain or across chains), vanity wallets, token locker, LP locker, airdrop pools, on-chain messages, token burner, approval revoker and balance checker. Non-custodial: keys stay in your browser.";

export const metadata: Metadata = {
  title: "Tools: multisender, lockers, airdrops, vanity",
  description: DESCRIPTION,
  keywords: ["token locker", "LP locker", "airdrop tool", "on-chain message", "token burner", "revoke approvals", "bulk USDC", "Solana multisender", "Solana to Arc", "Arc to Solana", "multisender", "CCTP", "vanity address", "Arc mainnet"],
  alternates: { canonical: "/tools" },
  openGraph: { title: `${BRAND} tools: multisender, lockers, airdrops`, description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/tools" },
};

// Rendered per request (connection()): the hub reads ?tool= with useSearchParams, which in a PRERENDERED route bails out
// to the client, so production served the chip row and an empty hub (v448, 2026-11-11). Dynamic, the hub is in the HTML
// (node_modules/next/dist/docs/01-app/03-api-reference/04-functions/use-search-params.md, "Dynamic Rendering").
export default async function ToolsLayout({ children }: { children: React.ReactNode }) {
  await connection();
  return children;
}
