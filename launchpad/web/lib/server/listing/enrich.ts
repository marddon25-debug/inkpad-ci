import "server-only";
import { chainIdOn } from "../../listing/sites";
import type { CreatorField, ListingData } from "../../listing/package";

/**
 * Fill the token's empty website / socials / logo / banner / description from where they already
 * exist in public: DEX Screener's token info and GeckoTerminal's token info (both keyless APIs,
 * read, never scraped). Only EMPTY fields are filled, every filled field names its source
 * (ListingData.found), and the creator sees and can change each one before paying. A field with
 * no public source stays empty; the description falls back to a plain factual sentence.
 */

const TIMEOUT = 5_000;
async function getJson(url: string): Promise<unknown> {
  try {
    const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT), cache: "no-store" });
    return r.status === 200 ? await r.json() : null;
  } catch {
    return null;
  }
}

const https = (u: unknown): string => (typeof u === "string" && /^https:\/\/[^\s]+$/i.test(u) && u.length <= 400 ? u : "");
const handle = (h: unknown): string => (typeof h === "string" ? h.trim().replace(/^@/, "") : "");

type Found = Partial<Record<CreatorField, string>>;

async function fromDexscreener(chain: string, address: string): Promise<{ v: Found; src: string }> {
  const id = chainIdOn("dexscreener", chain);
  if (!id) return { v: {}, src: "DEX Screener" };
  const body = await getJson(`https://api.dexscreener.com/tokens/v1/${id}/${address}`);
  const info = Array.isArray(body) ? (body.find((p: { info?: unknown }) => p?.info) as { info?: Record<string, unknown> } | undefined)?.info : undefined;
  const v: Found = {};
  if (info) {
    const sites = (info.websites as { url?: string }[] | undefined) ?? [];
    const socials = (info.socials as { url?: string; type?: string }[] | undefined) ?? [];
    v.website = https(sites[0]?.url);
    v.twitter = https(socials.find((s) => s.type === "twitter")?.url);
    v.telegram = https(socials.find((s) => s.type === "telegram")?.url);
    v.discord = https(socials.find((s) => s.type === "discord")?.url);
    v.logoUrl = https(info.imageUrl);
    v.bannerUrl = https(info.header);
  }
  return { v, src: "DEX Screener" };
}

async function fromGecko(chain: string, address: string): Promise<{ v: Found; src: string }> {
  const id = chainIdOn("geckoterminal", chain);
  if (!id) return { v: {}, src: "GeckoTerminal" };
  const body = (await getJson(`https://api.geckoterminal.com/api/v2/networks/${id}/tokens/${address}/info`)) as { data?: { attributes?: Record<string, unknown> } } | null;
  const a = body?.data?.attributes;
  const v: Found = {};
  if (a) {
    v.website = https((a.websites as string[] | undefined)?.[0]);
    const tw = handle(a.twitter_handle);
    const tg = handle(a.telegram_handle);
    if (/^[A-Za-z0-9_]{1,15}$/.test(tw)) v.twitter = `https://x.com/${tw}`;
    if (/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(tg)) v.telegram = `https://t.me/${tg}`;
    v.discord = https(a.discord_url);
    const img = https(a.image_url);
    if (img && !/missing/i.test(img)) v.logoUrl = img;
    const desc = typeof a.description === "string" ? a.description.replace(/<[^>]*>/g, "").trim() : "";
    if (desc.length >= 40) v.description = desc.slice(0, 1000);
  }
  return { v, src: "GeckoTerminal" };
}

const FIELDS: CreatorField[] = ["website", "twitter", "telegram", "discord", "logoUrl", "bannerUrl", "description"];

/** The token's data with its empty fields filled from public sources, each one labelled. */
export async function enrich(d: ListingData): Promise<ListingData> {
  if (!d.mainnet) return d;
  const empty = FIELDS.filter((k) => !d[k]);
  if (!empty.length) return d;
  const sources = await Promise.all([fromDexscreener(d.chain, d.address), fromGecko(d.chain, d.address)]);
  const out: ListingData = { ...d, found: { ...(d.found ?? {}) } };
  for (const k of empty) {
    for (const s of sources) {
      const v = s.v[k];
      if (v) { out[k] = v; out.found![k] = s.src; break; }
    }
  }
  // No description anywhere: one plain sentence of facts, labelled as drafted.
  if (!out.description) {
    out.description = `${d.name} (${d.symbol}) is a token on ${d.chainName}, launched on UniPad. Contract ${d.address}.`;
    out.found!.description = "drafted from the token's facts";
  }
  return out;
}
