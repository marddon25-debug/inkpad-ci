// The app can be served under a sub-path (e.g. /launchpad on 0xvault.dev). Next's
// `basePath` prefixes <Link>, the router, and static assets automatically - but NOT
// raw fetch() calls. So every client-side call to an /api route must go through
// withBase() to reach /launchpad/api/... instead of the (404) root /api/....
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH || "";

/** Prefix an absolute app path (e.g. "/api/tokens") with the configured base path. */
export const withBase = (p: string): string => (p.startsWith("/") ? `${BASE_PATH}${p}` : p);

/** Logos stored on chain before the move to unipad.club point at the retired 0xvault.dev host (it now answers
 *  402). Serve the same file from this site instead; any other URL is returned unchanged. */
export function siteAsset(url: string): string {
  const m = /^https:\/\/(?:www\.)?0xvault\.dev\/launchpad(\/.*)$/i.exec(url ?? "");
  return m ? withBase(m[1]) : url;
}
