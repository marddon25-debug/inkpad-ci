import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";
import { BRAND } from "@/lib/format";

// The page is a client component, so this layout carries its metadata. Every claim is one the code keeps: approvals
// are found from on-chain logs and confirmed by a live read, a chain that cannot be scanned says so, and a revoke
// costs the network fee only (no UniPad fee).
const DESCRIPTION = "Free token approval checker and revoke tool for 32 EVM chains and Solana: see every contract that may spend your tokens or NFTs (ERC-20 allowances, NFT approvals, Permit2, Solana delegates), what is at risk, and revoke one or many. Paste any address to look, read-only. You pay the network fee only.";

export const metadata: Metadata = {
  title: "Revoke approvals on every chain",
  description: DESCRIPTION,
  keywords: ["revoke approvals", "token approval checker", "revoke allowance", "Permit2 revoke", "setApprovalForAll revoke", "wallet security", "Arc", "Base", "Ethereum", "Elysium", "Solana delegate revoke"],
  alternates: { canonical: "/revoke" },
  openGraph: { title: `${BRAND}: revoke token approvals on every chain`, description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/revoke" },
};

export default function RevokeLayout({ children }: { children: React.ReactNode }) {
  return children;
}
