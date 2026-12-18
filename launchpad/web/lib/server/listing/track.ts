import "server-only";
import { chainIdOn, type SiteId } from "../../listing/sites";

/**
 * Listing status, read from each site's own PUBLIC, keyless API - never by scraping a page.
 * Only the sites that publish such an API are checked here; every other site's state is what the
 * creator or the operator reports. Each answer is three-valued: a read that failed is "unknown",
 * never "not listed" (an unreachable API is not evidence).
 */

export type Seen = { site: SiteId; listed: boolean | null; enhanced?: boolean | null; url?: string; note?: string };

const TIMEOUT = 6_000;
async function getJson(url: string): Promise<{ status: number; body: unknown } | null> {
  try {
    const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT), cache: "no-store" });
    const body = r.status === 200 ? await r.json().catch(() => null) : null;
    return { status: r.status, body };
  } catch {
    return null;
  }
}

/** DEX Screener: pairs exist = listed (it indexes on-chain); `info` on a pair = Enhanced Token
 *  Info is live. https://docs.dexscreener.com/api/reference (tokens/v1). */
export async function dexscreener(chain: string, address: string): Promise<Seen> {
  const id = chainIdOn("dexscreener", chain);
  if (!id) return { site: "dexscreener", listed: null, note: "network not covered" };
  const r = await getJson(`https://api.dexscreener.com/tokens/v1/${id}/${address}`);
  if (!r || r.status !== 200 || !Array.isArray(r.body)) return { site: "dexscreener", listed: null, note: r ? `API answered ${r.status}` : "API unreachable" };
  const pairs = r.body as { url?: string; info?: { imageUrl?: string } }[];
  // Paid Enhanced Token Info: its order's own status (approved / on-hold / cancelled).
  const o = await getJson(`https://api.dexscreener.com/orders/v1/${id}/${address}`);
  const orders = (o?.status === 200 ? ((o.body as { orders?: { type?: string; status?: string }[] })?.orders ?? (Array.isArray(o.body) ? o.body : [])) : null) as { type?: string; status?: string }[] | null;
  const profile = orders?.find((x) => x.type === "tokenProfile");
  return {
    site: "dexscreener",
    listed: pairs.length > 0,
    enhanced: profile ? profile.status === "approved" : pairs.length > 0 ? pairs.some((p) => !!p.info?.imageUrl) : null,
    url: pairs[0]?.url,
    note: profile ? `Enhanced Token Info order: ${profile.status ?? "unknown"}` : undefined,
  };
}

/** GeckoTerminal: the token resource exists = listed; its info carries an image/description once
 *  a token-info update was approved. https://apiguide.geckoterminal.com */
export async function geckoterminal(chain: string, address: string): Promise<Seen> {
  const id = chainIdOn("geckoterminal", chain);
  if (!id) return { site: "geckoterminal", listed: null, note: "network not covered" };
  const r = await getJson(`https://api.geckoterminal.com/api/v2/networks/${id}/tokens/${address}/info`);
  if (!r) return { site: "geckoterminal", listed: null, note: "API unreachable" };
  if (r.status === 404) return { site: "geckoterminal", listed: false };
  if (r.status !== 200) return { site: "geckoterminal", listed: null, note: `API answered ${r.status}` };
  const a = (r.body as { data?: { attributes?: { image_url?: string | null; description?: string | null } } })?.data?.attributes;
  const img = a?.image_url && a.image_url !== "missing.png" && !/missing/.test(a.image_url);
  return { site: "geckoterminal", listed: true, enhanced: !!(img || a?.description), url: `https://www.geckoterminal.com/${id}/tokens/${address}` };
}

/** CoinGecko: the public contract lookup answers 200 only for a listed coin. */
export async function coingecko(chain: string, address: string): Promise<Seen> {
  const id = chainIdOn("coingecko", chain);
  if (!id) return { site: "coingecko", listed: null, note: "network not covered" };
  const r = await getJson(`https://api.coingecko.com/api/v3/coins/${id}/contract/${address.toLowerCase()}`);
  if (!r) return { site: "coingecko", listed: null, note: "API unreachable" };
  if (r.status === 404) return { site: "coingecko", listed: false };
  if (r.status !== 200) return { site: "coingecko", listed: null, note: `API answered ${r.status}` };
  const slug = (r.body as { id?: string })?.id;
  return { site: "coingecko", listed: true, url: slug ? `https://www.coingecko.com/en/coins/${slug}` : undefined };
}

export const TRACKERS: Partial<Record<SiteId, (chain: string, address: string) => Promise<Seen>>> = {
  dexscreener,
  geckoterminal,
  coingecko,
};
