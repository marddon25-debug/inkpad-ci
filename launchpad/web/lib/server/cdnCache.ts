/**
 * CDN caching for SHAREABLE GET answers - the same bytes for every visitor at a given URL.
 *
 * Vercel's CDN keeps a response that carries `s-maxage` and answers repeats of the same URL
 * from the edge without invoking the function at all. With `stale-while-revalidate` an
 * expired copy is still served instantly while ONE background request refreshes it, so the
 * function runs at most about once per `s-maxage` per URL per region, however many tabs are
 * polling. That is the single biggest lever on Active CPU (the Hobby plan's ~4 h/month).
 *
 * `max-age=0` keeps browsers from caching (polls still revalidate at the edge every tick).
 *
 * NEVER use this on per-user, signed or money-path answers (quotes to sign, balances,
 * deposits, plans, anything reading cookies or an auth header): the cache key is the URL
 * only. Only attach it to SUCCESSFUL answers - an error stays uncached.
 */
export function cdnCache(sMaxAge: number, swr: number = sMaxAge * 10): string {
  return `public, max-age=0, s-maxage=${Math.max(1, Math.round(sMaxAge))}, stale-while-revalidate=${Math.max(0, Math.round(swr))}`;
}

/** `{ "cache-control": ... }`, ready to spread into a NextResponse's headers. */
export function cdnHeaders(sMaxAge: number, swr?: number): Record<string, string> {
  return { "cache-control": cdnCache(sMaxAge, swr) };
}
