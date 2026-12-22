import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { siteOrigin, siteUrl } from "@/lib/server/tokenInfo";
import { INKPAD_SITE, isInkpadHost } from "@/lib/inkpad/site";
import { ELYSPAD, STARKPAD_ORIGIN, isElyspadHost, isStarkpadHost } from "@/lib/site";

/**
 * Token pages have to be crawlable for any of the rest of this to matter, and the two
 * machine-readable feeds have to be crawlable too. Everything that is per-wallet or
 * operator-only is kept out: those pages have no stable public content, and indexing them
 * only spends crawl budget.
 *
 * Longest-match wins in Google's robots implementation, so the explicit allows below beat
 * the blanket /api/ disallow. On starkpad.fun the sitemap and host are STARKPad's own.
 */
/** Search and answer engines' AI crawlers (OpenAI, Anthropic, Perplexity, Google, Apple, Microsoft, Meta, Common Crawl). */
const AI_CRAWLERS = [
  "GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "Claude-User", "anthropic-ai",
  "PerplexityBot", "Perplexity-User", "Google-Extended", "Applebot-Extended", "bingbot", "meta-externalagent", "CCBot",
];

export default async function robots(): Promise<MetadataRoute.Robots> {
  // Rules match the URL a crawler requests, which carries the basePath. "/admin" never matched
  // "/launchpad/admin", so every Disallow here was a no-op in production.
  const bp = (process.env.NEXT_PUBLIC_BASE_PATH || "").replace(/\/$/, "");
  const at = (path: string) => `${bp}${path}`;
  const host = INKPAD_SITE ? "" : ((await headers()).get("host") ?? "").split(":")[0].toLowerCase(); // (asking would cancel the caching)
  const starkpad = isStarkpadHost(host);
  const elyspad = isElyspadHost(host);
  // INK Launcher's own site: its pages, the token cards and the token logos are for crawlers; the rest of the API is not.
  if (INKPAD_SITE || isInkpadHost(host)) {
    return {
      rules: ["*", ...AI_CRAWLERS].map((userAgent) => ({ userAgent, allow: [at("/ink"), at("/api/ink-token/")], disallow: [at("/api/"), at("/ink/portfolio")] })),
      sitemap: siteUrl("/sitemap.xml"),
      host: siteOrigin(),
    };
  }
  return {
    // AI answer engines are welcomed by name: a crawler that matches a named group reads ONLY that group, so each
    // gets the same rules as everyone else (an empty named group would also have dropped the Disallows).
    rules: ["*", ...AI_CRAWLERS].map((userAgent) => ({
      userAgent,
      allow: [at("/"), at("/api/token-info"), at("/api/tokenlist")],
      disallow: [at("/api/"), at("/admin"), at("/owner"), at("/portfolio"), at("/referrals"), at("/u/")],
    })),
    sitemap: starkpad ? `${STARKPAD_ORIGIN}${bp}/sitemap.xml` : elyspad ? `${ELYSPAD.origin}${bp}/sitemap.xml` : siteUrl("/sitemap.xml"),
    // Host: is a bare origin, never a basePath-prefixed path.
    host: starkpad ? STARKPAD_ORIGIN : elyspad ? ELYSPAD.origin : siteOrigin(),
  };
}
