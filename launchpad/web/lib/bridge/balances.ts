// Pure helpers for the unified bridge's balance feature ("pick from what you hold"): which tokens
// to read on a chain, the stable key each balance is filed under, and how a raw balance reads in
// the picker. Kept out of the server module so the node test can load it and the browser and the
// server share one definition of a balance key and its display (they must agree, or "your funds"
// would list a balance the picker can't match back to a token).
import { BRIDGE_TOKENS, type BridgeToken } from "./route";

/** The key a balance is filed under: `${chainId}:${SYMBOL}`, matching a BridgeToken. */
export const balanceKey = (t: Pick<BridgeToken, "chainId" | "symbol">): string => `${t.chainId}:${t.symbol.toUpperCase()}`;

export interface TokenBalance { key: string; chainId: number; symbol: string; currency: string; decimals: number; raw: string }
/** A chain's balances, or null when the chain couldn't be read (the UI shows "—", never 0). */
export type ChainBalances = TokenBalance[] | null;

/** The tokens to read on a chain: the catalog tokens there, plus any by-address tokens the user
 *  added on that chain (de-duplicated by key, so an added token that is already curated is read once). */
export function tokensForChain(chainId: number, extra: readonly BridgeToken[] = []): BridgeToken[] {
  const base = BRIDGE_TOKENS.filter((t) => t.chainId === chainId);
  const ex = extra.filter((t) => t.chainId === chainId && !base.some((b) => balanceKey(b) === balanceKey(t)));
  return [...base, ...ex];
}

/** A raw integer balance (in `decimals`) as a short human string. Never rounds a tiny non-zero
 *  up to 0 — a dust balance shows "<0.0001", so the UI never implies the user holds nothing when
 *  they hold a little. Large numbers get thousands separators. */
export function fmtBalance(raw: string | bigint, decimals: number): string {
  let v: bigint;
  try { v = typeof raw === "bigint" ? raw : BigInt(raw || "0"); } catch { return "0"; }
  if (v <= 0n) return "0";
  const n = Number(v) / 10 ** decimals;
  if (!Number.isFinite(n)) return "0";
  if (n > 0 && n < 0.0001) return "<0.0001";
  if (n >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString(undefined, { maximumFractionDigits: 4 });
  return n.toLocaleString(undefined, { maximumSignificantDigits: 4 });
}

/** True when a raw balance is a positive amount (a "holding" worth surfacing). */
export const hasBalance = (raw: string | undefined): boolean => {
  if (!raw) return false;
  try { return BigInt(raw) > 0n; } catch { return false; }
};
