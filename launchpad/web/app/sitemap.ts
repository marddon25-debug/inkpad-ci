import type { MetadataRoute } from "next";
import { hiddenLaunches } from "@/lib/server/starknet/launchStage";
import { onlyListed } from "@/lib/starknet/launchStage";
import { CHAINS } from "@/lib/chains";
import { allTokenInfo, siteUrl, tokenPageUrl } from "@/lib/server/tokenInfo";
import { headers } from "next/headers";
import { listLaunches } from "@/lib/server/starknet/launches";
import { ARC_ONLY, ELYSIUM_KEY, isLaunchChain } from "@/lib/arcOnly";
import { ELYSPAD, STARKPAD_ORIGIN, isElyspadHost, isStarkpadHost } from "@/lib/site";
import { INKPAD_SITE, inkTokenHref, isInkpadHost } from "@/lib/inkpad/site";
import { PRODUCTS } from "@/lib/seo/products";
import { STOCKS } from "@/lib/stocks";

/**
 * Enumerates every launched token so a crawler can reach pages nothing links to directly.
 *
 * Two hard limits, on purpose:
 *  - TOKEN_CAP bounds the file. The sitemap protocol allows 50k URLs; a launchpad can mint
 *    tokens without limit, so the newest TOKEN_CAP are listed and the rest are reachable
 *    through the feed. Raise it (or split into generateSitemaps pages) before it bites.
 *  - BUDGET_MS bounds the wait. A cold multi-chain scan can take a while, and a sitemap
 *    that times out is worse than one carrying only the static routes.
 */
const TOKEN_CAP = 5000;
const BUDGET_MS = 12_000;

// 15 minutes: new enough that a launch is discoverable the same hour, cheap enough that a
// crawler cannot turn this into a full rescan per hit.
export const revalidate = 900;

type Freq = MetadataRoute.Sitemap[number]["changeFrequency"];
const STATIC_ROUTES: { path: string; priority: number; changeFrequency: Freq }[] = [
  { path: "/", priority: 1, changeFrequency: "hourly" },
  { path: "/create", priority: 0.9, changeFrequency: "weekly" },
  { path: "/bundle", priority: 0.9, changeFrequency: "weekly" },
  { path: "/tools", priority: 0.9, changeFrequency: "weekly" },
  { path: "/revoke", priority: 0.8, changeFrequency: "weekly" },
  { path: "/bridge", priority: 0.8, changeFrequency: "weekly" },
  { path: "/swap", priority: 0.8, changeFrequency: "weekly" },
  { path: "/stocks", priority: 0.8, changeFrequency: "daily" },
  { path: "/stocks/tokens", priority: 0.6, changeFrequency: "daily" },
  { path: "/otc", priority: 0.6, changeFrequency: "daily" },
  { path: "/copytrade", priority: 0.6, changeFrequency: "weekly" },
  { path: "/simulate", priority: 0.6, changeFrequency: "monthly" },
  { path: "/unipool", priority: 0.5, changeFrequency: "weekly" },
  { path: "/lock", priority: 0.5, changeFrequency: "weekly" },
  { path: "/products", priority: 0.8, changeFrequency: "weekly" },
  ...PRODUCTS.map((p) => ({ path: `/products/${p.slug}`, priority: 0.8, changeFrequency: "monthly" as Freq })),
  { path: "/whitepaper", priority: 0.5, changeFrequency: "monthly" },
  { path: "/terms", priority: 0.3, changeFrequency: "monthly" },
  { path: "/upcoming", priority: 0.6, changeFrequency: "hourly" },
  { path: "/feed", priority: 0.5, changeFrequency: "hourly" },
  { path: "/kol", priority: 0.4, changeFrequency: "weekly" },
  { path: "/dao", priority: 0.4, changeFrequency: "daily" },
  { path: "/scan", priority: 0.5, changeFrequency: "weekly" },
  // Arc-only: /chains and every other chain's page redirect to Arc's, and UniPad hosts send /starknet to
  // starkpad.fun (which lists it in its own sitemap). A sitemap lists only URLs that answer 200.
  ...(ARC_ONLY ? [] : [{ path: "/chains", priority: 0.7, changeFrequency: "daily" as Freq }]),
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date();
  // starkpad.fun: STARKPad's own pages and its launches' token pages, at its own origin.
  const host = INKPAD_SITE ? "" : ((await headers()).get("host") ?? "").split(":")[0].toLowerCase(); // (asking would cancel the caching)
  if (isStarkpadHost(host)) {
    const bp = (process.env.NEXT_PUBLIC_BASE_PATH || "").replace(/\/$/, "");
    const o = `${STARKPAD_ORIGIN}${bp}`;
    const launches = await Promise.race([listLaunches(500).then(async (l) => onlyListed(l, await hiddenLaunches())).catch(() => []), new Promise<never[]>((r) => setTimeout(() => r([]), BUDGET_MS))]);
    return [
      { url: `${o}/starknet`, lastModified: now, changeFrequency: "hourly", priority: 1 },
      { url: `${o}/starknet/docs`, lastModified: now, changeFrequency: "weekly", priority: 0.8 },
      ...launches.map((l) => ({ url: `${o}/terminal/${l.token}?chain=starknet`, lastModified: new Date(l.createdAt || now), changeFrequency: "hourly" as const, priority: 0.7 })),
    ];
  }
  // INK Launcher's own site: its pages and its tokens' pages, nothing of the shared app's.
  if (INKPAD_SITE || isInkpadHost(host)) {
    const tokens = await Promise.race([allTokenInfo().catch(() => []), new Promise<[]>((res) => setTimeout(() => res([]), BUDGET_MS))]);
    const pages: [string, number, Freq][] = [["/ink", 1, "hourly"], ["/ink/terminal", 0.9, "hourly"], ["/ink/launch", 0.9, "weekly"], ["/ink/bundle", 0.8, "weekly"], ["/ink/bridge", 0.8, "weekly"], ["/ink/tools", 0.7, "weekly"], ["/ink/docs", 0.7, "weekly"]];
    return [
      ...pages.map(([p, priority, changeFrequency]) => ({ url: siteUrl(p), lastModified: now, changeFrequency, priority })),
      ...tokens.filter((t) => t.chain === "ink-mainnet").slice(0, TOKEN_CAP).map((t) => ({ url: siteUrl(inkTokenHref(t.address) ?? "/ink"), lastModified: t.launchedAt ? new Date(t.launchedAt * 1000) : now, changeFrequency: "hourly" as const, priority: 0.8 })),
    ];
  }
  // ElysPad (elyspad.unipad.club): its home is Elysium's launchpad page, at its own origin
  if (isElyspadHost(host)) {
    const bp = (process.env.NEXT_PUBLIC_BASE_PATH || "").replace(/\/$/, "");
    const live = isLaunchChain(CHAINS.find((c) => c.key === ELYSIUM_KEY));
    return live ? [{ url: `${ELYSPAD.origin}${bp}/chain/${ELYSIUM_KEY}`, lastModified: now, changeFrequency: "hourly", priority: 1 }] : [];
  }
  const base: MetadataRoute.Sitemap = STATIC_ROUTES.map((r) => ({
    url: siteUrl(r.path),
    lastModified: now,
    changeFrequency: r.changeFrequency,
    priority: r.priority,
  }));
  for (const c of CHAINS) {
    if (ARC_ONLY && !isLaunchChain(c)) continue;
    base.push({ url: siteUrl(`/chain/${c.key}`), lastModified: now, changeFrequency: "hourly", priority: 0.6 });
  }

  // Never let a slow or throttled RPC hold the sitemap open. The static routes alone are a
  // valid sitemap; the token URLs come back on the next revalidation.
  const tokens = await Promise.race([
    allTokenInfo().catch(() => []),
    new Promise<[]>((res) => setTimeout(() => res([]), BUDGET_MS)),
  ]);

  const entries = tokens
    .slice()
    .sort((a, b) => (b.launchedAt ?? 0) - (a.launchedAt ?? 0)) // newest first, so the cap keeps what matters
    .slice(0, TOKEN_CAP)
    .map((t) => ({
      // The chain is part of the canonical URL: an address alone is ambiguous across the
      // chains this app serves.
      url: tokenPageUrl(t.chain, t.address),
      lastModified: t.launchedAt ? new Date(t.launchedAt * 1000) : now,
      changeFrequency: "hourly" as const,
      priority: 0.9,
    }));

  // Every listed tokenized stock has its own page (static catalog, no network).
  const stocks = STOCKS.map((st) => ({ url: siteUrl(`/stocks/${st.chain}/${st.address}`), lastModified: now, changeFrequency: "daily" as const, priority: 0.5 }));

  return [...base, ...entries, ...stocks];
}
