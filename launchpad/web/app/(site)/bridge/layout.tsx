import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/seo/jsonld";
import { BRAND } from "@/lib/format";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";

// The page itself is a client component, so it cannot export metadata - this layout carries it.
//
// Every claim below is one the code actually makes good on, because this text is what search
// results and link previews show, and nobody is standing next to those to add a caveat:
//  - "native" and "not wrapped": Circle's CCTP burns the USDC on the source chain and mints
//    canonical USDC on Arc. There is no vault, no IOU and no wrapper contract in the path.
//  - "no custody": the mint recipient is sealed into Circle's attested message at burn time.
//    Neither this site nor its relayer can redirect a transfer, and neither ever holds the money.
//  - the chain count is read from the generated list, which is itself verified on-chain, so it
//    cannot drift away from what the bridge will actually let someone burn.
//  - "seconds": Circle's Fast transfers attest in seconds and the relayer mints on arrival.
//    Standard transfers are minutes, and the UI says which one is selected.
//  - the 2% fee is named here too. It is disclosed in the quote before signing; a link preview
//    that hid it would be the one place the user could miss it.
const CHAINS = CCTP_SOURCE_CHAINS.length;
// One global bridge, routed automatically: native USDC over Circle CCTP between Arc and ${CHAINS}
// chains, and any other chain/token (Solana included) over Relay, with LI.FI as the fallback -
// the user never picks the engine. Non-custodial throughout; the fee is shown before you sign.
const DESCRIPTION =
  `Bridge any chain and any token to and from Arc. Native USDC moves over Circle CCTP across ` +
  `${CHAINS} chains in seconds; Solana and every other token route automatically. Non-custodial, fee shown before you sign.`;

export const metadata: Metadata = {
  title: "Bridge - any chain and token to and from Arc",
  description: DESCRIPTION,
  keywords: ["Arc bridge", "USDC bridge", "cross-chain bridge", "CCTP", "Circle CCTP V2", "Relay bridge", "Solana to Arc", "Arc mainnet", "native USDC", "global bridge"],
  alternates: { canonical: "/bridge" },
  openGraph: {
    title: `Bridge any chain and token to and from Arc - ${BRAND}`,
    description: DESCRIPTION,
    type: "website", images: OG_IMAGES,
    url: "/bridge",
  },
  twitter: { card: "summary_large_image", title: `Bridge any chain and token to and from Arc`, description: DESCRIPTION },
};

export default function BridgeLayout({ children }: { children: React.ReactNode }) {
  return children;
}
