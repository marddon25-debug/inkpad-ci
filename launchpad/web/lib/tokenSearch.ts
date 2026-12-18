// Any-token search: what a query is, how results rank, and what to warn about. Pure (no I/O) so
// scripts/token-search.test.mjs imports it; lib/server/tokenSearch.ts does the reading.
//
// RANK = exact-match tier first (the address itself, then the exact ticker, then a name/ticker
// prefix), then lib/trendScore.ts's score off the same inputs every Trending list uses (volume,
// liquidity, cap, trades), plus a nudge for UniPad's own launches. A ticker match never stands
// alone: every hit carries its contract, and a hit that shares a major token's ticker without being
// it is flagged.

import { trendScore } from "./trendScore";

export type QueryKind = "evm" | "solana" | "ton" | "tron" | "move" | "starknet" | "text";

/** What the query looks like. Address shapes win over text; an empty/short query is "text". */
export function detectQuery(raw: string): { kind: QueryKind; q: string } {
  const q = raw.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(q)) return { kind: "evm", q };
  if (/^0x[0-9a-fA-F]{1,64}::\w+::\w+$/.test(q)) return { kind: "move", q };
  if (/^(EQ|UQ|kQ|0Q)[A-Za-z0-9_-]{46}$/.test(q)) return { kind: "ton", q };
  if (/^0x[0-9a-fA-F]{50,64}$/.test(q)) return { kind: "starknet", q };
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(q)) return { kind: "tron", q };
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q)) return { kind: "solana", q };
  return { kind: "text", q: q.replace(/^\$/, "") };
}

export interface SearchHit {
  /** our chain key (app chain, or the terminal's indexed chain key) */
  chain: string;
  address: string;
  name: string;
  symbol: string;
  logo: string;
  priceUsd: number | null;
  mcapUsd: number | null;
  liquidityUsd: number | null;
  vol24hUsd: number | null;
  txns24h: number | null;
  /** 24h price move in percent (negative = down); null/absent = unknown, shown as "-" */
  change24hPct?: number | null;
  /** launched on UniPad */
  ours: boolean;
  href: string;
  flags: string[];
  /** rank key (higher first) */
  score: number;
}

/** Tickers people impersonate, with the contracts that ARE the real thing (lowercase). A hit with
 *  one of these tickers on any other contract is flagged; an unlisted real deployment is flagged
 *  too, which is the safe direction. */
export const MAJOR_TICKERS: Record<string, string[]> = {
  USDC: ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0xaf88d065e77c8cc2239327c5edb3a432268e5831", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", "0x3600000000000000000000000000000000000000", "epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v"],
  USDT: ["0xdac17f958d2ee523a2206206994597c13d831ec7", "0x55d398326f99059ff775485246999027b3197955", "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", "es9vmfrzacermjfrf4h2fyd4kconky11mcce8benwnyb"],
  WETH: ["0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", "0x4200000000000000000000000000000000000006", "0x82af49447d8a07e3bd95bd0d56f35241523fbab1"],
  WBTC: ["0x2260fac5e5542a773aa44fbcfedf7c193bc2c599"],
  PEPE: ["0x6982508145454ce325ddbe47a25d4ec3d2311933"],
  SOL: ["so11111111111111111111111111111111111111112"],
  BTC: [], ETH: [], BNB: [],
};

export function flagsFor(h: Pick<SearchHit, "symbol" | "address" | "liquidityUsd" | "ours">): string[] {
  const out: string[] = [];
  const sym = h.symbol.trim().replace(/^\$/, "").toUpperCase();
  const real = MAJOR_TICKERS[sym];
  if (real && !h.ours && !real.includes(h.address.toLowerCase())) out.push(`not the official ${sym}`);
  if (h.liquidityUsd !== null && h.liquidityUsd < 1_000) out.push("low liquidity");
  if (h.liquidityUsd === null && !h.ours) out.push("liquidity unknown");
  return out;
}

/** Exact-match tier: 3 = the address, 2 = the exact ticker, 1 = name/ticker prefix, 0 = other. */
export function matchTier(h: Pick<SearchHit, "address" | "symbol" | "name">, q: string): number {
  const s = q.trim().replace(/^\$/, "").toLowerCase();
  if (!s) return 0;
  if (h.address.toLowerCase() === s) return 3;
  if (h.symbol.toLowerCase() === s) return 2;
  if (h.symbol.toLowerCase().startsWith(s) || h.name.toLowerCase().startsWith(s)) return 1;
  return 0;
}

/** Rank key: the tier dominates, then the trend score (0..100), then our own launch (+8). A copycat
 *  flag costs 200 (below every genuine hit in its tier); low liquidity costs 10. */
export function rankHit(h: Omit<SearchHit, "score" | "flags"> & { flags?: string[] }, q: string, nowSec: number): number {
  const t = trendScore({
    vol24hUsd: h.vol24hUsd, vol1hUsd: null, mcapUsd: h.mcapUsd, liquidityUsd: h.liquidityUsd, holders: null, newBuyers6h: null,
    txns24h: h.txns24h, traders24h: null, topTraderShare: null, roundTripShare: null, lastTradeAt: null, devHoldsBps: null, topHolderPct: null,
  }, nowSec).score;
  const flags = h.flags ?? [];
  // a copycat of a major ticker drops below every genuine hit of the same tier (the trend score
  // spans 0..100 and a busy copycat can out-trade the original)
  const penalty = (flags.some((f) => f.startsWith("not the official")) ? 200 : 0) + (flags.includes("low liquidity") ? 10 : 0);
  return matchTier(h, q) * 1000 + (t ?? 0) + (h.ours ? 8 : 0) - penalty;
}

/** One hit per (chain, contract): the one with the deepest liquidity (it is the main pool). */
export function dedupeHits<T extends Pick<SearchHit, "chain" | "address" | "liquidityUsd" | "ours">>(hits: readonly T[]): T[] {
  const best = new Map<string, T>();
  for (const h of hits) {
    const k = `${h.chain}:${h.address.toLowerCase()}`;
    const cur = best.get(k);
    if (!cur || (h.ours && !cur.ours) || (h.ours === cur.ours && (h.liquidityUsd ?? -1) > (cur.liquidityUsd ?? -1))) best.set(k, h);
  }
  return [...best.values()];
}
