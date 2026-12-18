// Which coins the STARKPad bridge offers per chain, and how a coin no single provider delivers is chained. Pure (no
// I/O): the server (lib/server/starknet/bridgeCoins.ts, bridgeOut.ts) builds on these and tests import them directly.
import type { BridgeToken } from "./bridgeFallback";

/** A coin as the pickers show it. `chained`: no single provider delivers it from Starknet; it arrives as the chain's
 *  USDC and is swapped there (a second signature, in the wallet on that chain). */
export interface Coin extends BridgeToken { chained?: boolean; rank?: number }

/** Solana's native SOL as the swap routers name it (Jupiter, LI.FI: the system program id). */
export const SOL_NATIVE = "11111111111111111111111111111111";
export const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const EVM_NATIVE = "0x0000000000000000000000000000000000000000";

/** First in every list, in this order, when the chain has them: its own coin, the dollars, then the majors. */
const LEAD = ["USDC", "USDT", "USDT0", "USD₮0", "ETH", "WETH", "SOL", "BNB", "POL", "AVAX", "WBTC", "cbBTC", "BTCB", "USDe", "DAI", "PYUSD", "USDG", "EURC", "LINK", "UNI", "AAVE", "ARB", "OP", "JUP", "BONK", "WIF"];
export const DEFAULT_COINS = 30;

/** The default list for one chain: native coin first, then LEAD, then Layerswap's own destination rank, capped. */
export function defaultCoins(tokens: Coin[], native: string, cap = DEFAULT_COINS): Coin[] {
  const seen = new Set<string>();
  const uniq = tokens.filter((t) => t.symbol && !seen.has(t.symbol.toUpperCase()) && seen.add(t.symbol.toUpperCase()));
  const lead = (t: Coin) => (t.symbol === native ? -1 : LEAD.indexOf(t.symbol) === -1 ? 999 : LEAD.indexOf(t.symbol));
  return uniq.sort((a, b) => lead(a) - lead(b) || (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.symbol.localeCompare(b.symbol)).slice(0, cap);
}

/** Search one chain's coins by ticker (prefix first, then contains) or by contract address (exact, case-blind). */
export function matchCoins(tokens: Coin[], q: string, cap = 40): Coin[] {
  const s = q.trim();
  if (!s) return [];
  const addr = /^0x[0-9a-fA-F]{40}$/.test(s) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
  if (addr) return tokens.filter((t) => t.contract && t.contract.toLowerCase() === s.toLowerCase()).slice(0, cap);
  // "USDT" finds USD₮0 (Arbitrum, Polygon...): the tether sign reads as T.
  const norm = (x: string) => x.toUpperCase().replace(/₮/g, "T");
  const u = norm(s);
  const pre = tokens.filter((t) => norm(t.symbol).startsWith(u));
  const mid = tokens.filter((t) => !norm(t.symbol).startsWith(u) && norm(t.symbol).includes(u));
  return [...pre, ...mid].slice(0, cap);
}

/** The address the swap routers take for a coin on that chain (native coins have none on Layerswap). */
export function routerAddress(t: { contract: string | null }, type: string): string {
  if (t.contract) return t.contract;
  return type === "solana" ? SOL_NATIVE : EVM_NATIVE;
}

/** Raw units -> decimal string, exact (no float). */
export function rawToDecimal(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, "0");
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return (decimals ? s.slice(0, -decimals) : s) + (frac ? "." + frac : "");
}
/** A decimal amount -> raw units, rounded DOWN (never asks to swap more than arrived). */
export function decimalToRaw(v: number | string, decimals: number): bigint {
  const str = typeof v === "number" ? v.toFixed(Math.min(decimals, 18)) : v;
  const [w, f = ""] = str.split(".");
  if (!/^\d+$/.test(w || "0") || !/^\d*$/.test(f)) return 0n;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** How much the destination swap may sell: what actually arrived in the wallet, never more than the plan said
 *  (the rest of the wallet's balance is the user's own, not this transfer's). */
export function swapInput(planned: bigint, before: bigint | null, now: bigint | null): bigint {
  if (now === null) return 0n;
  const arrived = before === null ? now : now > before ? now - before : 0n;
  return arrived < planned ? arrived : planned;
}

/** The second leg's plain-words warning, shown BEFORE the user starts. */
export function secondSignNote(chain: string, native: string, refuel: boolean): string {
  return `2 signatures: this one on Starknet, then a swap in your ${chain} wallet once the USDC lands${refuel ? ` (the bridge brings a little ${native} for its gas)` : ` (needs a little ${native} there for gas)`}. If that swap fails or you skip it, the USDC stays in your ${chain} wallet.`;
}
