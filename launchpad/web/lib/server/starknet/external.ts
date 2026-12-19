import "server-only";
import { scrubFeatured, STARKPAD_TOKEN } from "../../starknet/featuredScrub";
import { snAddress } from "../../starknet/encode";
import { kvLoad, kvSave } from "../kv";
import { changeOver } from "../../starknet/boardRows";
import { qubytTokens } from "./qubyt";
import { crawlReady, crawlStep, type CrawlPage, type CrawlSort, type CrawlState } from "../../starknet/launchyCrawl";

/**
 * Starknet tokens launched on OTHER launchpads, listed and traded on STARKPad next to our own.
 * Source: Launchy (starklaunchy.fun), whose public token list (`/api/ui/tokens`, cursor-paged) is
 * read at most every 3 minutes and cached here, so STARKPad never leans on it per visitor. Since 2026-12-12 EVERY launch
 * (lib/starknet/launchyCrawl.ts: ~17 requests a step, the whole list re-read every ~8 steps; it was capped at 600).
 * Launchy tokens trade on Ekubo pools, which STARKPad's swap reaches directly.
 * Also Qubyt (qubyt.fun, 2026-12-06): its public markets list, read at most every 5 minutes (./qubyt.ts); its tokens
 * trade on Ekubo pools from their first block too.
 *
 * FEATURED: the owner's own tokens, pinned to the top of the board.
 */
// The old $STARKPAD (launched on Launchy 2026-10-11): hidden at the owner's request, then brought back and pinned
// first, owner 2026-12-05 ("i want this to be on the starkpad launchpad").
export const FEATURED_TOKENS: string[] = [STARKPAD_TOKEN];
/** Never listed on STARKPad, and its token page / terminal say "no longer listed": the owner's request. Covers outside
 *  tokens AND STARKPad's own launches (the staged-launch hidden set includes it: lib/server/starknet/launchStage.ts). */
export const HIDDEN_TOKENS: string[] = [
  // STARKStock ($STARSTOCK, paired with $STARKPAD): typo in the name, being relaunched; "hide starstock from all pages,
  // like at all" (owner 2026-12-19)
  "0x005aced0bff85802a406af54c6fff4135ee06cc1c7bf793bdaa30fc59d9eb39b",
];
/** Launchy's own token, listed on the board by address (owner 2026-12-16); look-alikes named after it stay off. */
export const LISTED_NAMED_LAUNCHY: string[] = ["0x03663d816450fa6d639d9d3e0b72187007d733266d70fc507a20671c32a7bfd1"];
const hidden = (t: string) => HIDDEN_TOKENS.some((h) => BigInt(h) === BigInt(t));

/** The quote tokens Launchy pools pair against besides STRK (fixed: a token list that misses one
 *  would leave every token paired with it without a market). */
export const LAUNCHY_QUOTES: Record<string, { address: string; symbol: string; decimals: number }> = {
  ZEC: { address: "0x05ce53b9b68fb8e9ecab9283a96d97948914733fd6ed8d9a53a276a419497841", symbol: "ZEC", decimals: 8 },
  strkBTC: { address: "0x0787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135", symbol: "strkBTC", decimals: 8 },
};

const LAUNCHY = "https://starklaunchy.fun";
export interface ExternalToken {
  token: string; name: string; symbol: string; logo: string; source: "launchy" | "qubyt" | "featured"; url: string;
  quoteSymbol: string; mcapUsd: number | null; volume24hUsd: number | null; change24hPct: number | null;
  holders: number | null; trades24h: number | null; createdAt: number; lastTradeAt: number | null;
  /** [unix seconds, price in the quote token] for a sparkline. */
  spark: [number, number][];
  /** 1h / 6h price change from the full history at fetch time (the spark is only the last 40 points); null = history too short */
  ch1h?: number | null; ch6h?: number | null; ch5m?: number | null;
  /** The token's own links from its metadata (Qubyt: website / X / Telegram), https only */
  links?: { website?: string; twitter?: string; telegram?: string };
  /** Qubyt tokens only: kept through the board API so the row is tagged "Qubyt" (not "Launchy"). */
  pad?: "qubyt";
  /** Qubyt tokens only: their launcher and the creator its API reports (creator page + claim card) */
  launcher?: string; creator?: string;
}

interface LaunchyItem {
  name: string; symbol: string; address: string; createdAt: string; isLaunched: boolean; quoteSymbol: string;
  change24hPct: number | null; logoImageUrl: string | null; marketCapUsd: number | null; volume24hUsd: number | null;
  tradeCount24h: number | null; holderCount: number | null; lastTradeAt: number | null; priceHistory?: [number, number][];
}

let cache: CrawlState<ExternalToken> | null = null;
let inflight: Promise<ExternalToken[]> | null = null;

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
// Their logo hosting: Supabase storage, and since 2026-12 their own asset path (every logo was refused by the
// Supabase-only check, so the whole board fell back to letter marks). Both are served through /api/logo.
const safeUrl = (u: unknown) => (typeof u === "string" && (/^https:\/\/[a-z0-9.-]+\.supabase\.co\/storage\/v1\/object\/public\//i.test(u) || /^https:\/\/starklaunchy\.fun\/api\/assets\/token-logos\/[A-Za-z0-9_-]{8,128}$/.test(u)) ? u : "");
const clean = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f<>]/g, "").slice(0, n);

/** One list item as our entry, or null (not launched, a bad address, that launchpad's own token or one named after it). */
function toExternal(t: LaunchyItem): ExternalToken | null {
  const token = snAddress(t.address);
  if (!token || !t.isLaunched) return null;
  // tokens named after that launchpad: not listed, except its real $Launchy token (owner 2026-12-16: "launchy, yes.. add it")
  if ((/launchy/i.test(String(t.symbol)) || /launchy/i.test(String(t.name))) && !LISTED_NAMED_LAUNCHY.some((a) => BigInt(a) === BigInt(token))) return null;
  return {
    token, name: clean(t.name, 64), symbol: clean(t.symbol, 16), logo: safeUrl(t.logoImageUrl), source: "launchy", url: `${LAUNCHY}/token/${t.address}`,
    quoteSymbol: clean(t.quoteSymbol, 12), mcapUsd: num(t.marketCapUsd), volume24hUsd: num(t.volume24hUsd), change24hPct: num(t.change24hPct),
    holders: num(t.holderCount), trades24h: num(t.tradeCount24h), createdAt: Date.parse(t.createdAt) || 0, lastTradeAt: num(t.lastTradeAt),
    ...(() => {
      const hist = Array.isArray(t.priceHistory) ? t.priceHistory.filter((p) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) : [];
      return { spark: hist.slice(-40), ch1h: changeOver(hist, 3600), ch6h: changeOver(hist, 21600) };
    })(),
  };
}

/** One page of their list (trending or newest order), or null when refused twice. Pages are spaced 200 ms apart. */
async function launchyPage(sort: CrawlSort, cursor: string): Promise<CrawlPage<ExternalToken>> {
  const c = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
  // (the canonical query directly: the bare path 307s here, which cost a second request per page)
  const url = sort === "trending" ? `${LAUNCHY}/api/ui/tokens?sort=trending&status=all&pair=all${c}` : `${LAUNCHY}/api/ui/tokens?sort=newest&status=all&pair=all${c}`;
  const get = () => fetch(url, { cache: "no-store", headers: { accept: "application/json", "user-agent": "STARKPad/1.0 (+https://0xvault.dev/starknet)" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  await new Promise((res) => setTimeout(res, 200));
  // A refused page once more after a pause (a burst limit), else this phase stops (the crawler resumes it next step).
  let r = await get();
  if (!r?.ok) {
    await new Promise((res) => setTimeout(res, 1500));
    r = await get();
  }
  if (!r?.ok) return null;
  const j = (await r.json().catch(() => null)) as { items?: LaunchyItem[]; nextCursor?: string | null } | null;
  if (!j || !Array.isArray(j.items)) return null;
  return { items: j.items.map(toExternal).filter((t): t is ExternalToken => !!t), next: j.nextCursor ?? "" };
}

const KV_KEY = "starknet:external:launchy:v1";
/** One crawl step (lib/starknet/launchyCrawl.ts: head + newest + a slice of the full sweep; every launch, not the first
 *  600). Inside a backoff window (their list refused) nothing is fetched and the held list is served. */
function refresh(): Promise<ExternalToken[]> {
  if (!crawlReady(cache)) return Promise.resolve(cache?.list ?? []);
  inflight ??= crawlStep(cache, launchyPage)
    .then(async (next) => {
      cache = next;
      if (next.list.length) await kvSave(KV_KEY, next).catch(() => {});
      return next.list;
    })
    .catch(() => cache?.list ?? [])
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/**
 * Launchy's tokens, never slow: memory, else the shared store (every server instance), else a
 * fetch. A list older than 3 minutes is served at once and refreshed in the background.
 */
async function launchyTokens(): Promise<ExternalToken[]> {
  if (!cache) {
    const stored = await kvLoad<CrawlState<ExternalToken> | null>(KV_KEY, null).catch(() => null);
    if (stored?.list?.length) cache = stored;
  }
  if (cache?.list.length) {
    if (Date.now() - cache.at > 180_000) void refresh();
    return cache.list;
  }
  return refresh();
}

/** Every other launchpad's tokens (Launchy, then Qubyt): one failing never hides the other; a token on both is listed
 *  once (Launchy's entry). A Qubyt entry never carries a featured token ($STARKPAD is never another pad's). */
export async function externalTokens(): Promise<ExternalToken[]> {
  const [l, q] = await Promise.allSettled([launchyTokens(), qubytTokens()]);
  const launchy = l.status === "fulfilled" ? l.value : [];
  const seen = new Set(launchy.map((t) => BigInt(t.token)));
  const qubyt = (q.status === "fulfilled" ? q.value : []).filter((t) => !seen.has(BigInt(t.token)) && !FEATURED_TOKENS.some((f) => BigInt(f) === BigInt(t.token)));
  return [...launchy, ...qubyt].filter((t) => !hidden(t.token)).map(own);
}

/** The owner's featured tokens are STARKPad's: no other launchpad's name, tag or link ever travels with them (owner
 *  2026-12-06: "don't show anything named Launchy anywhere related to STARKPad"). Their market data is kept. */
// (and $STARKPAD carries STARKPad's own logo, never one hosted by another launchpad)
const own = (t: ExternalToken): ExternalToken => {
  const o = scrubFeatured(t, FEATURED_TOKENS);
  return BigInt(o.token) === BigInt(STARKPAD_TOKEN) ? { ...o, logo: "/starkpad-512.png" } : o;
};
