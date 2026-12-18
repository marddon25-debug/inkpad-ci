import "server-only";
import { kvLoad, kvSave } from "../kv";
import { parseQubyt, qubytBackoffMs, QUBYT_ORIGIN, type QubytToken } from "../../starknet/qubytSource";

/**
 * Qubyt's (qubyt.fun) Starknet launches, listed on STARKPad next to Launchy's (lib/starknet/qubytSource.ts has the
 * research). Light on their API by design (2026-12-06: AVNU / Ekubo / CoinGecko rate-limited this server's IP and
 * froze the tapes): two GETs (all markets + latest swaps) at most every 5 minutes for the whole server, never per
 * visitor; a 429 or failure backs off (Retry-After, else doubling up to 1 h) and keeps serving the last good list.
 * Trades, price and holders on the token page come from the chain (Ekubo pools), as for every external token.
 */
// v2 2026-12-06: entries carry launcher + creator (a v1 copy has neither)
const KV_KEY = "starknet:external:qubyt:v2";
const FRESH_MS = 5 * 60_000;
const UA = { accept: "application/json", "user-agent": "STARKPad/1.0 (+https://starkpad.fun)" };

let cache: { at: number; list: QubytToken[] } | null = null;
let inflight: Promise<QubytToken[]> | null = null;
let failures = 0;
let nextTryAt = 0;

// (no TS parameter property: the tests load server files in Node's strip-only TypeScript mode)
class Refused extends Error {
  retryAfter: number | null;
  constructor(retryAfter: number | null) { super("qubyt refused"); this.retryAfter = retryAfter; }
}

async function getJson(path: string): Promise<{ items?: unknown[]; total?: number } | null> {
  const r = await fetch(`${QUBYT_ORIGIN}${path}`, { cache: "no-store", headers: UA, signal: AbortSignal.timeout(10_000) });
  if (r.status === 429 || r.status === 503) throw new Refused(Number(r.headers.get("retry-after")) || null);
  if (!r.ok || !(r.headers.get("content-type") ?? "").includes("json")) throw new Error(`qubyt ${r.status}`);
  return (await r.json()) as { items?: unknown[]; total?: number } | null;
}

async function fetchQubyt(): Promise<QubytToken[]> {
  // One after the other (not a burst): the markets list first; the swaps only add last-trade times and the spark.
  const markets = await getJson("/api/v1/markets?limit=200");
  const items = Array.isArray(markets?.items) ? markets!.items! : [];
  const swaps = await getJson("/api/v1/swaps?limit=200").then((j) => (Array.isArray(j?.items) ? j!.items! : [])).catch((e) => {
    if (e instanceof Refused) throw e;
    return [] as unknown[];
  });
  return parseQubyt(items, swaps);
}

function refresh(): Promise<QubytToken[]> {
  if (Date.now() < nextTryAt) return Promise.resolve(cache?.list ?? []);
  inflight ??= fetchQubyt()
    .then(async (list) => {
      failures = 0;
      nextTryAt = Date.now() + FRESH_MS;
      // An empty answer never replaces a list we have (an API hiccup is not "every token gone").
      if (list.length || !cache) {
        cache = { at: Date.now(), list };
        await kvSave(KV_KEY, cache).catch(() => {});
      }
      return cache.list;
    })
    .catch((e) => {
      nextTryAt = Date.now() + qubytBackoffMs(failures++, e instanceof Refused ? e.retryAfter : null);
      return cache?.list ?? [];
    })
    .finally(() => { inflight = null; });
  return inflight;
}

/** Qubyt's tokens, never slow: memory, else the shared store, else one fetch. Older than 5 min: served at once,
 *  refreshed behind (unless backing off). */
export async function qubytTokens(): Promise<QubytToken[]> {
  if (!cache) {
    const stored = await kvLoad<{ at: number; list: QubytToken[] } | null>(KV_KEY, null).catch(() => null);
    if (stored?.list?.length) { cache = stored; nextTryAt = stored.at + FRESH_MS; }
  }
  if (cache) {
    if (Date.now() - cache.at > FRESH_MS) void refresh();
    return cache.list;
  }
  return refresh();
}
