// Pure parsers for GeckoTerminal's keyless responses, used by lib/server/terminal.ts. Kept out of
// the server module (which imports "server-only") so node tests can run them directly.

/** GeckoTerminal network ids of the chains the terminal serves. */
export const GT_NETWORK: Record<string, string> = {
  robinhood: "robinhood",
  "bsc-mainnet": "bsc",
  "base-mainnet": "base",
  "monad-mainnet": "monad",
  "arc-mainnet": "arc",
  "zksync-mainnet": "zksync",
};
export const GT_API = "https://api.geckoterminal.com/api/v2";
/** Starknet is not an EVM chain: the terminal serves it from indexers alone (no RPC client). */
export const STARKNET_GT_NETWORK = "starknet-alpha";

/** A Starknet felt (0x + 1-64 hex) as the canonical 0x + 64 lowercase hex, or "" if not one.
 *  Indexers disagree on zero-padding (GeckoTerminal sent a 63-digit trader next to 64-digit
 *  token addresses), so every comparison goes through this. */
export function feltHex(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  return "0x" + BigInt(s).toString(16).padStart(64, "0");
}
/** starknet_keccak selectors (keccak256(name) & (2^250 - 1)) of the ERC-20 views the terminal
 *  reads; Cairo 1 tokens use snake_case, older ones camelCase. */
export const STARKNET_SELECTORS = {
  total_supply: "0x1557182e4359a1f0c6301278e8f5b35a776ab58d39892581e357578fb287836",
  totalSupply: "0x80aa9fdbfaf9615e4afc7f5f722e265daca5ccc655360fa5ccacf9c267936d",
  decimals: "0x4c4fb1ab068f6039d5780c68dd0fa2f8742cceb3426d19667778ca7f3518a9",
} as const;

/** A starknet_call result as an integer: one felt, or a u256 as [low, high] felts. */
export function starknetUint(result: unknown): bigint | null {
  if (!Array.isArray(result) || !result.length || result.length > 2) return null;
  const parts = result.map((x) => (typeof x === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(x) ? BigInt(x) : null));
  if (parts.some((x) => x === null)) return null;
  const [lo, hi = 0n] = parts as bigint[];
  if (lo >= 1n << 128n && parts.length === 2) return null; // a u256 low limb never exceeds 128 bits
  return lo + (hi << 128n);
}

/** A Starknet token address: a felt longer than an EVM address (which is what tells them apart). */
export const isStarknetAddress = (v: string): boolean => /^0x[0-9a-fA-F]{41,64}$/.test(v.trim());

export interface GtTrade {
  time: number;
  side: "buy" | "sell";
  priceUsd: number;
  tokenAmount: number;
  quoteAmount: number;
  valueUsd: number;
  trader: string;
  txHash: string;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** `/networks/{net}/pools/{pool}/trades` rows -> trades of `token`, oldest first. The side is the
 *  TOKEN's: GeckoTerminal's own `kind` is relative to the pool's base token, which may be the
 *  other side, so it is derived from which address the token moved through instead. */
export interface GtIdRules {
  /** Canonical form of a token address, for comparing (Starknet felts, Move coin types). */
  token: (v: unknown) => string;
  trader: (v: unknown) => string;
  tx: (v: unknown) => string;
}

export function parseGtTrades(rows: unknown, token: string, opts: { felt?: boolean; ids?: GtIdRules } = {}): GtTrade[] | null {
  if (!Array.isArray(rows)) return null;
  const ids = opts.ids;
  const norm = ids ? ids.token : opts.felt ? feltHex : (v: unknown) => String(v ?? "").toLowerCase();
  const t = norm(token);
  if (!t) return null;
  const out: GtTrade[] = [];
  for (const row of rows) {
    const a = (row as any)?.attributes ?? {};
    const sold = norm(a.from_token_address) === t;
    const bought = norm(a.to_token_address) === t;
    if (sold === bought) continue; // neither side (or both) is this token: not its trade
    const tokenAmount = num(sold ? a.from_token_amount : a.to_token_amount);
    const quoteAmount = num(sold ? a.to_token_amount : a.from_token_amount);
    const time = Math.floor(Date.parse(String(a.block_timestamp ?? "")) / 1000);
    if (!(tokenAmount > 0) || !(quoteAmount > 0) || !Number.isFinite(time)) continue;
    out.push({
      time,
      side: sold ? "sell" : "buy",
      priceUsd: num(sold ? a.price_from_in_usd : a.price_to_in_usd),
      tokenAmount,
      quoteAmount,
      valueUsd: num(a.volume_in_usd),
      trader: ids ? ids.trader(a.tx_from_address) : opts.felt ? feltHex(a.tx_from_address) : EVM_ADDRESS.test(String(a.tx_from_address ?? "")) ? String(a.tx_from_address) : "",
      txHash: ids ? ids.tx(a.tx_hash) : opts.felt ? feltHex(a.tx_hash) : /^0x[0-9a-fA-F]{64}$/.test(String(a.tx_hash ?? "")) ? String(a.tx_hash) : "",
    });
  }
  out.sort((x, y) => x.time - y.time);
  // GeckoTerminal can list one swap twice (seen on Aptos: same tx, side and amounts, adjacent).
  const seen = new Set<string>();
  return out.filter((t) => {
    if (!t.txHash) return true;
    const k = `${t.txHash}|${t.side}|${t.tokenAmount}|${t.quoteAmount}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** `/networks/{net}/tokens/{t}/info` -> holder count and top-10 share, or null when unread. */
export function parseGtHolders(json: unknown): { count: number; top10Pct: number; asOf: number } | null {
  const h = (json as any)?.data?.attributes?.holders;
  const count = num(h?.count);
  if (!h || !(count > 0)) return null;
  const asOf = Math.floor(Date.parse(String(h?.last_updated ?? "")) / 1000);
  return { count, top10Pct: Math.min(100, Math.max(0, num(h?.distribution_percentage?.top_10))), asOf: Number.isFinite(asOf) ? asOf : 0 };
}
