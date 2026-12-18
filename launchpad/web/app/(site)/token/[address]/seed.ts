// The token page's first-screen seed (server only): the layout (./layout.tsx) awaits it on a DIRECT load, so the price,
// stat tiles and the chart's opening candles are in the document's FIRST bytes; an in-app tap (an RSC request) skips it.
import "server-only";
import type { PollSeedEntry } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import type { ElysSeed } from "./TokenPageClient";
import { candlesPath, initialChartTf, SEED_PAGE } from "@/lib/elysium/chartPages";
import type { ElysiumDetail } from "@/lib/elysium/market";
import { noteElysiumView } from "@/lib/elysium/recentViewed";
import { CANDLE_TFS } from "@/lib/server/tokenCandles";

// The trade boxes' code rides the first load for every chain but Elysium (components/TradeChunksPreload.tsx): proxy.ts
// passes the URL's ?chain= as x-token-chain. Unknown chain: preloaded, as before.
//
// FIRST SCREEN FROM THE SERVER. The page is a client component that read everything after hydration, so on a throttled
// phone the price waited for ~700 KB of JS and then a fetch (4.9 s, 2026-11-11). Here the server asks its OWN token
// routes (same caches, same budgets) for the summary and the market, briefly, and hands the answers to the page's
// polls (lib/client/poll.ts PollSeed): the price, market cap and stat tiles are in the HTML, shown as `stale` and
// revalidated right after hydration. A miss inside SEED_WAIT_MS sends no seed: the page reads as it always did.
// Arc only for now: the page's server render reads on the shell's default chain (Arc), so only its keys match.
const SEED_CHAIN = "arc-mainnet";
const SEED_WAIT_MS = 350;
// Elysium's token read: the proxy answers a seed from its last good copy at once (x-elysium-seed, up to 2 min old), so
// this longer cap only ever costs time for a token NOBODY opened recently. Such a token used to miss the 350 ms seed
// (the indexer takes ~0.3 s + the hop) and its header waited for the page's whole JS: RAVE 7.8 s on a throttled phone,
// first load, 2026-11-11. Waiting up to 1.2 s on the server still paints it seconds earlier.
const ELYS_COLD_WAIT_MS = 1_200;
const SEED_MAX_BYTES = 200_000;
const SEED_TRADES = 50; // Elysium: the tape's newest 50 in the HTML, the rest read after hydration

export async function seedFor(address: string, chain: string, h: Headers): Promise<Record<string, PollSeedEntry>> {
  if (chain !== SEED_CHAIN || !/^0x[0-9a-fA-F]{40}$/.test(address)) return {};
  const port = process.env.PORT;
  const host = h.get("host");
  const origin = port ? `http://127.0.0.1:${port}` : host ? `http://${host}` : "";
  if (!origin) return {};
  const urls = [withBase(`/api/token/${address}?chain=${chain}`), withBase(`/api/token/${address}/market?chain=${chain}`)];
  const out: Record<string, PollSeedEntry> = {};
  const read = async (u: string): Promise<string | null> => {
    try {
      const r = await fetch(origin + u, { cache: "no-store", signal: AbortSignal.timeout(SEED_WAIT_MS) });
      if (!r.ok) return null;
      const body = await r.text();
      return body.length <= SEED_MAX_BYTES ? body : null;
    } catch { return null; /* slow or down: no seed, the page fetches it itself */ }
  };
  // THE CHART (UX's usePadCandles, lib/client/chartData.ts): the 1h candle page, always (its `initial` names the timeframe
  // the history fits), read alongside the summary; then, when `initial` is another timeframe, that page too, so the chart
  // OPENS on it. Keys are the hook's exact URLs, built from the summary's token.address (what TokenChart passes).
  const candleUrl = (token: string, sec: number) => withBase(`/api/token/${encodeURIComponent(token)}/candles?chain=${encodeURIComponent(chain)}&tf=${sec}&limit=1500`);
  const t0 = Date.now();
  const [summary, market, hour] = await Promise.all([read(urls[0]), read(urls[1]), read(candleUrl(address, 3600))]);
  const at = Date.now();
  if (summary) out[urls[0]] = { body: summary, at };
  if (market) out[urls[1]] = { body: market, at };
  let token = "";
  try { token = String((JSON.parse(summary ?? "null") as { token?: { address?: string } } | null)?.token?.address ?? ""); } catch { /* no summary */ }
  if (hour && token.toLowerCase() === address.toLowerCase()) {
    out[candleUrl(token, 3600)] = { body: hour, at };
    let initial = "";
    try { initial = String((JSON.parse(hour) as { initial?: string }).initial ?? ""); } catch { /* not JSON */ }
    const tf = CANDLE_TFS.find((t) => t.k === initial);
    // only inside the first-flush budget: on a direct load the layout holds the document's first bytes for this
    if (tf && tf.s !== 3600 && Date.now() - t0 < SEED_WAIT_MS) {
      const page = await read(candleUrl(address, tf.s));
      if (page) out[candleUrl(token, tf.s)] = { body: page, at: Date.now() };
    }
  }
  return out;
}

// ELYSIUM: the indexer's token read and the opening timeframe's candles, from the same proxy cache, handed to the page
// (its elys state starts from them; no client re-read) and to ElysiumTokenPanel, which renders its header and stat
// tiles on the server from them (components/elysium/ElysiumMarket.tsx initial / initialAt / initialCandles).
export async function elysSeedFor(address: string, chain: string, h: Headers): Promise<ElysSeed | undefined> {
  if (chain !== "elysium-mainnet" || !/^0x[0-9a-fA-F]{40}$/.test(address)) return undefined;
  const port = process.env.PORT;
  const host = h.get("host");
  const origin = port ? `http://127.0.0.1:${port}` : host ? `http://${host}` : "";
  if (!origin) return undefined;
  noteElysiumView(address); // the warmer keeps this token's reads warm from now on
  // x-elysium-seed: the proxy answers from its last good read (up to 2 min old) at once instead of waiting on the
  // indexer, and says how old (X-Elysium-At); the panel revalidates any seed older than 5 s right after hydration.
  let at = Date.now();
  const get = async <T,>(path: string, waitMs = SEED_WAIT_MS): Promise<T | null> => {
    try {
      const r = await fetch(origin + withBase(`/api/elysium/market/${path}`), { cache: "no-store", headers: { "x-elysium-seed": "1" }, signal: AbortSignal.timeout(waitMs) });
      if (!r.ok) return null;
      const readAt = Number(r.headers.get("x-elysium-at"));
      if (Number.isFinite(readAt) && readAt > 0) at = Math.min(at, readAt);
      return (await r.json()) as T;
    } catch { return null; }
  };
  const detail = await get<ElysiumDetail>(`token/${address}`, ELYS_COLD_WAIT_MS);
  if (!detail) return undefined;
  if (!detail.pool) return { detail: null, at };
  const tf = initialChartTf((detail.recent ?? []).map((r) => r[0]), detail.created, Date.now() / 1000);
  const page = await get<{ upto?: number; more?: boolean; candles: unknown[] }>(candlesPath(address, tf, { limit: SEED_PAGE }));
  // The newest 50 trades only (`recent` is newest first): 200 were 64 KB raw / 18 KB gz of BOXA's document. The panel
  // reads the full tape right after hydration when `recentPartial` (ElysiumMarket.tsx mount effect); the opening
  // timeframe above was picked from all 200 (it needs only the 30th newest).
  const recent = detail.recent ?? [];
  const seeded: ElysiumDetail = recent.length > SEED_TRADES ? { ...detail, recent: recent.slice(0, SEED_TRADES), recentPartial: true } : detail;
  return { detail: seeded, at, ...(page && Array.isArray(page.candles) ? { candles: { tf, page: page as never } } : {}) };
}

