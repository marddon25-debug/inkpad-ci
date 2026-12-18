// The terminal's INDEXED chains: networks with no UniPad deployment, served from Dexscreener and
// GeckoTerminal alone (no RPC client), plus the chart's GeckoTerminal OHLCV for every chain.
// Ids were each checked live on 2026-10-10 (a GeckoTerminal trending pool looked up on
// Dexscreener under the id); `ds` is absent where Dexscreener does not list the chain, and then
// the stats come from GeckoTerminal's pool.
import type { Candle } from "@/components/PriceChart";
import type { GtIdRules } from "./terminalGt";

export type IdKind = "evm" | "ton" | "tron";

export interface IndexedChain {
  key: string;
  label: string;
  /** Dexscreener chain id. */
  ds?: string;
  /** GeckoTerminal network id. */
  gt: string;
  kind: IdKind;
  /** Explorer base: Etherscan/Blockscout-style /token /address /tx unless `explorerKind` says. */
  explorer: string;
  explorerKind?: "etherscan" | "tonviewer" | "tronscan";
}

export const INDEXED_CHAINS: IndexedChain[] = [
  { key: "ethereum", label: "Ethereum", ds: "ethereum", gt: "eth", kind: "evm", explorer: "https://etherscan.io" },
  { key: "arbitrum", label: "Arbitrum", ds: "arbitrum", gt: "arbitrum", kind: "evm", explorer: "https://arbiscan.io" },
  { key: "optimism", label: "OP Mainnet", ds: "optimism", gt: "optimism", kind: "evm", explorer: "https://optimistic.etherscan.io" },
  { key: "polygon", label: "Polygon", ds: "polygon", gt: "polygon_pos", kind: "evm", explorer: "https://polygonscan.com" },
  { key: "avalanche", label: "Avalanche", ds: "avalanche", gt: "avax", kind: "evm", explorer: "https://snowtrace.io" },
  { key: "hyperevm", label: "HyperEVM", ds: "hyperevm", gt: "hyperevm", kind: "evm", explorer: "https://hyperevmscan.io" },
  { key: "sonic", label: "Sonic", ds: "sonic", gt: "sonic", kind: "evm", explorer: "https://sonicscan.org" },
  { key: "berachain", label: "Berachain", ds: "berachain", gt: "berachain", kind: "evm", explorer: "https://berascan.com" },
  { key: "unichain", label: "Unichain", ds: "unichain", gt: "unichain", kind: "evm", explorer: "https://uniscan.xyz" },
  { key: "linea", label: "Linea", ds: "linea", gt: "linea", kind: "evm", explorer: "https://lineascan.build" },
  { key: "blast", label: "Blast", ds: "blast", gt: "blast", kind: "evm", explorer: "https://blastscan.io" },
  { key: "mantle", label: "Mantle", ds: "mantle", gt: "mantle", kind: "evm", explorer: "https://mantlescan.xyz" },
  { key: "scroll", label: "Scroll", ds: "scroll", gt: "scroll", kind: "evm", explorer: "https://scrollscan.com" },
  // era.zksync.network now 301s to explorer.zksync.io's home page (2026-10-16); the official
  // explorer serves /token/, /address/ and /tx/ (its router, read off the bundle).
  { key: "zksync", label: "zkSync Era", ds: "zksync", gt: "zksync", kind: "evm", explorer: "https://explorer.zksync.io" },
  { key: "abstract", label: "Abstract", ds: "abstract", gt: "abstract", kind: "evm", explorer: "https://abscan.org" },
  { key: "sei", label: "Sei", ds: "seiv2", gt: "sei-evm", kind: "evm", explorer: "https://seitrace.com" },
  { key: "celo", label: "Celo", ds: "celo", gt: "celo", kind: "evm", explorer: "https://celoscan.io" },
  { key: "ink", label: "Ink", ds: "ink", gt: "ink", kind: "evm", explorer: "https://explorer.inkonchain.com" },
  { key: "worldchain", label: "World Chain", ds: "worldchain", gt: "world-chain", kind: "evm", explorer: "https://worldscan.org" },
  { key: "apechain", label: "ApeChain", ds: "apechain", gt: "apechain", kind: "evm", explorer: "https://apescan.io" },
  { key: "soneium", label: "Soneium", ds: "soneium", gt: "soneium", kind: "evm", explorer: "https://soneium.blockscout.com" },
  { key: "plasma", label: "Plasma", gt: "plasma", kind: "evm", explorer: "https://plasmascan.to" },
  { key: "gnosis", label: "Gnosis", gt: "xdai", kind: "evm", explorer: "https://gnosisscan.io" },
  { key: "ton", label: "TON", ds: "ton", gt: "ton", kind: "ton", explorer: "https://tonviewer.com", explorerKind: "tonviewer" },
  { key: "tron", label: "Tron", ds: "tron", gt: "tron", kind: "tron", explorer: "https://tronscan.org", explorerKind: "tronscan" },
];

const BY_KEY = new Map(INDEXED_CHAINS.map((c) => [c.key, c]));
export const indexedChain = (key: string | null | undefined): IndexedChain | null => (key ? BY_KEY.get(key) ?? null : null);
export const INDEXED_EVM_CHAINS = INDEXED_CHAINS.filter((c) => c.kind === "evm");

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
/** TON user-friendly (EQ/UQ/kQ/0Q + 46 base64url) or raw (wc:64-hex) address. */
export const isTonAddress = (v: string): boolean => /^(EQ|UQ|kQ|0Q)[A-Za-z0-9_-]{46}$/.test(v.trim()) || /^-?\d:[0-9a-fA-F]{64}$/.test(v.trim());
/** Tron base58check address: T + 33 base58 characters. */
export const isTronAddress = (v: string): boolean => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(v.trim());

/** The canonical token id per chain kind (EVM lowercases; TON and Tron are case-sensitive). */
export function tokenId(kind: IdKind, v: unknown): string {
  const s = String(v ?? "").trim();
  if (kind === "evm") return /^0x[0-9a-fA-F]{40}$/.test(s) ? s.toLowerCase() : "";
  if (kind === "ton") return isTonAddress(s) ? s : "";
  return isTronAddress(s) ? s : "";
}

/** How GeckoTerminal ids compare and which trader / tx ids may be linked, per chain kind. */
export function idRules(kind: IdKind): GtIdRules {
  if (kind === "evm") {
    return {
      token: (v) => String(v ?? "").toLowerCase(),
      trader: (v) => (/^0x[0-9a-fA-F]{40}$/.test(String(v ?? "")) ? String(v) : ""),
      tx: (v) => (/^0x[0-9a-fA-F]{64}$/.test(String(v ?? "")) ? String(v) : ""),
    };
  }
  if (kind === "ton") {
    return {
      token: (v) => String(v ?? "").trim(),
      trader: (v) => (isTonAddress(String(v ?? "")) ? String(v).trim() : ""),
      tx: (v) => (/^[0-9a-fA-F]{64}$|^[A-Za-z0-9_+/=-]{43,44}$/.test(String(v ?? "")) ? String(v) : ""),
    };
  }
  return {
    token: (v) => String(v ?? "").trim(),
    trader: (v) => (isTronAddress(String(v ?? "")) ? String(v).trim() : ""),
    tx: (v) => (/^(0x)?[0-9a-fA-F]{64}$/.test(String(v ?? "")) ? String(v).replace(/^0x/, "") : ""),
  };
}

export function chainExplorer(c: IndexedChain) {
  const b = c.explorer;
  if (c.explorerKind === "tonviewer") return { token: (a: string) => `${b}/${a}`, address: (a: string) => `${b}/${a}`, tx: (h: string) => `${b}/transaction/${h}` };
  if (c.explorerKind === "tronscan") return { token: (a: string) => `${b}/#/token20/${a}`, address: (a: string) => `${b}/#/address/${a}`, tx: (h: string) => `${b}/#/transaction/${h}` };
  return { token: (a: string) => `${b}/token/${a}`, address: (a: string) => `${b}/address/${a}`, tx: (h: string) => `${b}/tx/${h}` };
}

// ── GeckoTerminal OHLCV (the chart) ─────────────────────────────────────────────────────────────

/** The chart's timeframes as GeckoTerminal OHLCV requests. */
export const GT_OHLCV_TF = {
  "1m": { tf: "minute", agg: 1 },
  "5m": { tf: "minute", agg: 5 },
  "15m": { tf: "minute", agg: 15 },
  "1h": { tf: "hour", agg: 1 },
  "4h": { tf: "hour", agg: 4 },
  "1d": { tf: "day", agg: 1 },
} as const;
export type OhlcvTf = keyof typeof GT_OHLCV_TF;

/** The request path for one pool's candles of `token` (in USD, that token's side). */
export function gtOhlcvPath(net: string, pool: string, token: string, tf: OhlcvTf, limit = 500): string {
  const { tf: unit, agg } = GT_OHLCV_TF[tf];
  return `/networks/${net}/pools/${encodeURIComponent(pool)}/ohlcv/${unit}?aggregate=${agg}&limit=${limit}&currency=usd&token=${encodeURIComponent(token)}`;
}

/** `ohlcv_list` ([ts, o, h, l, c, v], newest first) -> ascending candles; null when unread. */
export function parseGtOhlcv(json: unknown): Candle[] | null {
  const list = (json as any)?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return null;
  const out: Candle[] = [];
  for (const r of list) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const [t, o, h, l, c, v] = r.map(Number);
    if (![t, o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) continue;
    out.push({ time: Math.floor(t), open: o, high: Math.max(h, o, c), low: Math.min(l, o, c), close: c, volume: Number.isFinite(v) && v > 0 ? v : 0 });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

// ── GeckoTerminal token + pools (supply, market cap, and stats where Dexscreener is absent) ───

export interface GtWindows { m5: number; h1: number; h6: number; h24: number }
export interface GtPoolStats {
  pool: string;
  name: string;
  dex: string;
  createdAt: number;
  priceUsd: number;
  liquidityUsd: number;
  fdvUsd: number;
  mcapUsd: number;
  vol: GtWindows;
  buys: GtWindows;
  sells: GtWindows;
  change: GtWindows;
  quoteSymbol: string;
  quoteAddress: string;
}
export interface GtToken {
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: number;
  mcapUsd: number;
  fdvUsd: number;
  priceUsd: number;
  logo: string;
  /** The token's pools where it is the BASE token (so their prices and changes are its own), deepest first. */
  pools: GtPoolStats[];
}

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const win = (o: any, f: (x: any) => unknown): GtWindows => ({ m5: n(f(o?.m5)), h1: n(f(o?.h1)), h6: n(f(o?.h6)), h24: n(f(o?.h24)) });
/** GeckoTerminal relationship ids are "<network>_<address>"; the network id itself may hold "_". */
const idAddress = (id: unknown, net: string): string => {
  const s = String(id ?? "");
  return s.startsWith(`${net}_`) ? s.slice(net.length + 1) : "";
};
const safeUrl = (v: unknown): string => {
  try {
    const u = new URL(String(v ?? ""));
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString().slice(0, 1000) : "";
  } catch {
    return "";
  }
};

/** `/networks/{net}/tokens/{t}?include=top_pools` -> the token and its own (base-side) pools. */
export function parseGtToken(json: unknown, net: string, token: string, same: (a: unknown, b: string) => boolean): GtToken | null {
  const a = (json as any)?.data?.attributes;
  if (!a) return null;
  const tokens = new Map<string, any>();
  const included: any[] = Array.isArray((json as any)?.included) ? (json as any).included : [];
  for (const x of included) if (x?.type === "token") tokens.set(String(x.id), x.attributes);
  const pools: GtPoolStats[] = [];
  for (const p of included) {
    if (p?.type !== "pool") continue;
    const pa = p.attributes ?? {};
    const base = idAddress(p.relationships?.base_token?.data?.id, net);
    if (!same(base, token)) continue; // its prices and changes would be the OTHER token's
    const quoteId = String(p.relationships?.quote_token?.data?.id ?? "");
    const quote = tokens.get(quoteId);
    pools.push({
      pool: String(pa.address ?? ""),
      name: String(pa.name ?? "").slice(0, 80),
      dex: idAddress(p.relationships?.dex?.data?.id, net) || String(p.relationships?.dex?.data?.id ?? "").slice(0, 40),
      createdAt: Math.floor(Date.parse(String(pa.pool_created_at ?? "")) / 1000) || 0,
      priceUsd: n(pa.base_token_price_usd),
      liquidityUsd: n(pa.reserve_in_usd),
      fdvUsd: n(pa.fdv_usd),
      mcapUsd: n(pa.market_cap_usd),
      vol: win(pa.volume_usd, (x) => x),
      buys: win(pa.transactions, (x) => x?.buys),
      sells: win(pa.transactions, (x) => x?.sells),
      change: win(pa.price_change_percentage, (x) => x),
      quoteSymbol: String(quote?.symbol ?? "").slice(0, 32),
      quoteAddress: idAddress(quoteId, net),
    });
  }
  pools.sort((x, y) => y.liquidityUsd - x.liquidityUsd);
  const dec = Number(a.decimals);
  return {
    name: String(a.name ?? "").slice(0, 120),
    symbol: String(a.symbol ?? "").slice(0, 32),
    decimals: Number.isInteger(dec) && dec >= 0 && dec <= 36 ? dec : 0,
    totalSupply: n(a.normalized_total_supply),
    mcapUsd: n(a.market_cap_usd),
    fdvUsd: n(a.fdv_usd),
    priceUsd: n(a.price_usd),
    logo: safeUrl(a.image_url && a.image_url !== "missing.png" ? a.image_url : ""),
    pools,
  };
}
