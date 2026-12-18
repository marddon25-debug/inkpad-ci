// A token's public details at stable web addresses, for anything outside this site that cannot read a data URI:
//   /api/ink-token/<address>        metadata JSON (name, ticker, description, image, links)
//   /api/ink-token/<address>/logo   the logo as an image file
// The details come from the token's own on-chain metadata (written once at launch, never changed), so these answers
// never change for a token either. Pure: no imports. Tested in scripts/inkpad-token-meta.test.mjs.

const LOGO = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/]+=*)$/;

/** The logo's type and bytes from the on-chain data URI; null when there is none or it is not a small raster image. */
export function inkLogoBytes(dataUri: string | null | undefined): { mime: string; base64: string } | null {
  const m = LOGO.exec(dataUri ?? "");
  if (!m || m[2].length > 200_000) return null;
  return { mime: m[1] === "image/jpg" ? "image/jpeg" : m[1], base64: m[2] };
}

export interface InkTokenFacts {
  address: string; chainId: number; name: string; symbol: string; decimals: number; totalSupply: string;
  description: string; logoURI: string; website: string; creator: string;
  socials: { website?: string; twitter?: string; telegram?: string; discord?: string };
}

const http = (v: unknown): string => (typeof v === "string" && /^https:\/\/[^\s"<>]+$/.test(v) ? v : "");

/** The metadata document. `base` is this site's address for API paths (origin + basePath, no trailing slash) and
 *  `page` the token's page. A field the token does not have is "" or left out, never invented. */
export function inkTokenMetadata(t: InkTokenFacts, base: string, page: string): Record<string, unknown> {
  const has = !!inkLogoBytes(t.logoURI);
  const website = http(t.socials.website) || http(t.website);
  const links: Record<string, string> = {};
  if (website) links.website = website;
  for (const k of ["twitter", "telegram", "discord"] as const) { const v = http(t.socials[k]); if (v) links[k] = v; }
  return {
    name: t.name, symbol: t.symbol, decimals: t.decimals, address: t.address, chainId: t.chainId,
    totalSupply: t.totalSupply, description: t.description, creator: t.creator,
    image: has ? `${base}/api/ink-token/${t.address}/logo` : "",
    external_url: page,
    links,
    launchpad: "INK Launcher",
  };
}
