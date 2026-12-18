// $STARKPAD's official facts (shared by the server layout's JSON-LD / meta tags and the client block).
import { STARKPAD_TOKEN } from "./featuredScrub";

export { STARKPAD_TOKEN };
export const STARKPAD_X = "https://x.com/STARKPad_STRK";
export const STARKPAD_TG = "https://t.me/STARKPad_strknet";
export const STARKPAD_VOYAGER = `https://voyager.online/token/${STARKPAD_TOKEN}`;

/** Crawler-readable facts (JSON-LD): the organisation, its official channels and the token's contract on Starknet. */
export const STARKPAD_JSONLD = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: "STARKPad",
  url: "https://starkpad.fun/launchpad/starknet",
  logo: "https://starkpad.fun/launchpad/starkpad-512.png",
  sameAs: [STARKPAD_X, STARKPAD_TG],
  owns: {
    "@type": "Product",
    name: "$STARKPAD",
    category: "Cryptocurrency token (Starknet)",
    identifier: { "@type": "PropertyValue", propertyID: "Starknet contract address", value: STARKPAD_TOKEN },
    image: "https://starkpad.fun/launchpad/starkpad-512.png",
    url: STARKPAD_VOYAGER,
  },
};
