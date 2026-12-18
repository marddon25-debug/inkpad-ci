// Links from STARKPad (starkpad.fun) to the other sites. Absolute and WITH the /launchpad basePath: unipad.club serves
// the app under /launchpad, so a bare https://unipad.club/token/<addr> is a 404 (audit r6-nonevm-2).

/** An Arc token's page on UniPad. */
export const arcTokenUrl = (addr: string): string => `https://unipad.club/launchpad/token/${addr}?chain=arc-mainnet`;

/** STARKPad's home on its own site: used where the page may be served by another host (unipad.club), so the link is
 *  a plain cross-site navigation, never a prefetched Next link (that prefetch 307s to starkpad.fun and is CORS-blocked). */
export const STARKPAD_HOME = "https://starkpad.fun/launchpad/starknet";

/** Hosts that serve STARKPad's pages themselves (starkpad.fun, and local dev). On any other host (unipad.club, pad.cc)
 *  a /starknet link 307s to starkpad.fun, so it must not be prefetched: the cross-origin prefetch is CORS-blocked and
 *  logs an error (audit r6-nonevm-8). */
export function isStarkpadHost(host: string): boolean {
  const h = String(host).toLowerCase();
  return /(^|\.)starkpad\.fun$/.test(h) || h === "localhost" || h === "127.0.0.1" || h === "[::1]";
}
