// Elysium trade tape helpers, pure (no "@/" imports: the node tests load this file directly). The indexer's trade tuple
// (lib/elysium/market.ts ElysiumTrade) in the shape every UniPad tape and chart takes, plus the live candle fold.
import type { ElysiumTrade } from "./market";

/** Elysium has no public explorer: ElysPad's indexer serves a receipt page per transaction. */
export const elysiumTxUrl = (hash: string) => `https://elyspad-api.fly.dev/tx/${hash}`;
/** An indexer trade in the shape every UniPad tape and chart takes (prices and amounts in HYPE). */
/** `pool`: the pool it traded on ("venue:id" for v4, the pair for v2/v3), so the chart can price by the main pool only. */
export type ElysiumTapeTrade = { time: number; side: "buy" | "sell"; priceBase: number; baseAmount: number; tokenAmount: number; trader: string; txHash: string; block?: number; logIndex?: number; pool?: string };
export const toTapeTrade = (r: ElysiumTrade): ElysiumTapeTrade => ({ time: r[0], side: r[1] ? "buy" : "sell", priceBase: r[4], baseAmount: r[2], tokenAmount: r[3], trader: r[8] ?? "", txHash: r[5], block: r[6], logIndex: r[9] ?? undefined, pool: r[7] || undefined });
/** The live poll's answer (/api/elysium/market/trades/<token>?since=) as tape trades. */
export const pickElysiumTrades = (j: unknown): ElysiumTapeTrade[] | null => { const t = (j as { trades?: ElysiumTrade[] })?.trades; return Array.isArray(t) ? t.map(toTapeTrade) : null; };
/** Tape rows are unique by tx + log index (one tx can hold several swaps of a token: a one-tx bundle); rows indexed
 *  before the log index was kept fall back to tx + side + amounts. */
export const elysiumTapeKey = (t: ElysiumTapeTrade) => (t.logIndex != null ? `${t.txHash}:${t.logIndex}` : `${t.txHash}:${t.side}:${t.tokenAmount}:${t.baseAmount}`);

/** Every row of `lists` once (by elysiumTapeKey), newest first: block, then log index, then time. */
export function mergeTape(...lists: readonly (readonly ElysiumTapeTrade[])[]): ElysiumTapeTrade[] {
  const by = new Map<string, ElysiumTapeTrade>();
  for (const l of lists) for (const t of l) { const k = elysiumTapeKey(t); const had = by.get(k); if (!had || (!had.trader && t.trader)) by.set(k, t); }
  return [...by.values()].sort((a, b) => b.time - a.time || (b.block ?? 0) - (a.block ?? 0) || (b.logIndex ?? 0) - (a.logIndex ?? 0));
}

/** The tape's filter: everything, the viewer's own wallets, buys, or sells. */
export type TapeFilter = "all" | "mine" | "buy" | "sell";
export function filterTape(rows: readonly ElysiumTapeTrade[], f: TapeFilter, mine: ReadonlySet<string>): ElysiumTapeTrade[] {
  if (f === "all") return rows as ElysiumTapeTrade[];
  if (f === "mine") return rows.filter((t) => !!t.trader && mine.has(t.trader.toLowerCase()));
  return rows.filter((t) => t.side === f);
}

type OhlcCandle = { time: number; open: number; high: number; low: number; close: number; volume: number };
/** At most this many empty buckets are drawn between the last candle and a live trade (a tab left open for days at 1m
 *  jumps instead of building a 100k-bar series; the next candle read fills it properly). */
const MAX_GAP_FILL = 5_000;
/** Folds trades at or after a series' last candle into it (and new buckets after it), so the chart moves with the tape
 *  between candle reads. `tf` in seconds; prices and volume in USD at `k` per HYPE. Older trades are already in.
 *  `upto` (the indexer's /api/candles answer, 2026-11-10): the newest block the candles already hold; only trades in
 *  later blocks are folded (each trade of the last candle was counted twice before). `pool`: the token's price pool;
 *  trades on other pools add volume but never move the price (the server's candles price the same way, so a thin pool
 *  can't draw a wick on the newest candle).
 *  2026-11-11 (owner: "charts in timeframes are not working perfectly"), the same rules as elyspad-api's candles:
 *  - every bucket between the last candle and a live trade is drawn, flat at the last close with no volume (they were
 *    skipped, so a trade an hour later sat right next to the old candle on a 1m chart);
 *  - one transaction's trades on one pool count their NET HYPE (a zero-fee round trip bought and sold back in one tx
 *    drew a volume bar of both legs). */
export function foldLive<C extends OhlcCandle>(cs: C[], tf: number, trades: readonly ElysiumTapeTrade[], k: number, o: { upto?: number | null; pool?: string | null } = {}): C[] {
  if (!cs.length || !(k > 0) || !(tf > 0)) return cs;
  const last = cs[cs.length - 1];
  const upto = o.upto ?? -1, pool = o.pool?.toLowerCase() || null;
  const fresh = trades.filter((t) => t.time >= last.time && !(upto >= 0 && t.block != null && t.block <= upto)).sort((a, b) => a.time - b.time || (a.block ?? 0) - (b.block ?? 0) || (a.logIndex ?? 0) - (b.logIndex ?? 0));
  if (!fresh.length) return cs;
  const out = cs.slice(0, -1);
  let cur: C = { ...last };
  const net = new Map<string, number>(); // tx + pool -> signed HYPE so far
  for (const t of fresh) {
    const b = t.time - (t.time % tf), p = t.priceBase * k;
    if (b > cur.time) {
      out.push(cur);
      const c = cur.close;
      if ((b - cur.time) / tf - 1 <= MAX_GAP_FILL) for (let g = cur.time + tf; g < b; g += tf) out.push({ ...cur, time: g, open: c, high: c, low: c, close: c, volume: 0 });
      cur = { ...cur, time: b, open: c, high: c, low: c, close: c, volume: 0 };
    }
    if (!pool || !t.pool || t.pool.toLowerCase() === pool) { cur.high = Math.max(cur.high, p); cur.low = Math.min(cur.low, p); cur.close = p; }
    const key = `${t.txHash}|${t.pool ?? ""}`, was = net.get(key) ?? 0, now = was + (t.side === "buy" ? t.baseAmount : -t.baseAmount);
    net.set(key, now);
    cur.volume = Math.max(0, cur.volume + (Math.abs(now) - Math.abs(was)) * k); // a tx's legs share a time: one bucket
  }
  out.push(cur);
  return out;
}
