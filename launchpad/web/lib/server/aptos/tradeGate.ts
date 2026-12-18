import "server-only";
import type { MoveConfig } from "../../chains";
import { aptosMarketResource, aptosMarketState } from "../../move/aptosLive";

/**
 * Aptos history reads are the costly part of the shared per-IP Aptos Labs budget (an indexer query plus a node read
 * per transaction). The Market resource at the token address carries a `trades` counter, and reading it is one cheap
 * REST call: when it has not moved since the last full read, the cached tape is still exact and the indexer is not
 * touched. Returns the counter (null = unread: the caller then does the full read as before).
 */
const last = new Map<string, bigint>(); // key -> the trades counter of the last tape known to be complete
export async function aptosTradeCounter(m: MoveConfig, moduleAddress: string, token: string): Promise<{ trades: bigint; reserve: bigint } | null> {
  const urls = (m.readRpcUrls?.length ? m.readRpcUrls : [m.rpcUrl]).map((u) => u.replace(/\/$/, ""));
  const path = aptosMarketResource({ moduleAddress, module: m.module }, token);
  for (const u of urls) {
    try {
      const r = await fetch(`${u}${path}`, { cache: "no-store", signal: AbortSignal.timeout(4000) });
      if (!r.ok) continue;
      const s = aptosMarketState((await r.json())?.data);
      // The reserve the LAST trade left behind (v_n on the curve, the pool's once graduated): a tape whose newest row
      // carries it holds every trade so far, even when the indexer lags.
      if (s) return { trades: s.trades, reserve: s.graduated ? s.poolNative : s.vN };
    } catch { /* next endpoint */ }
  }
  return null;
}
/** True when `token`'s counter equals the one seen at the last full read (so the cached tape is current). */
export function aptosTapeCurrent(key: string, c: { trades: bigint } | null): boolean {
  return c !== null && last.get(key) === c.trades;
}
/** After a full read: remember the counter only when the newest row shows the market's current reserve. */
export function aptosTapeRead(key: string, c: { trades: bigint; reserve: bigint } | null, newestReserve: bigint | undefined): void {
  if (c === null || newestReserve === undefined || newestReserve !== c.reserve) { last.delete(key); return; }
  last.set(key, c.trades);
  if (last.size > 5_000) last.delete(last.keys().next().value!);
}
