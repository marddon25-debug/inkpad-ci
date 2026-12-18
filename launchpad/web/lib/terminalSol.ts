// Pure parsers for the terminal's Solana sources (Jupiter's keyless data API, the one jup.ag's
// own token pages read; it covers every Solana venue: Raydium, Meteora, Orca, pump.fun, ...).
// Solana addresses are base58 and CASE-SENSITIVE: never lowercase them.
import type { GtTrade } from "./terminalGt";

export const JUP_DATA_API = "https://datapi.jup.ag/v1";

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
/** A Solana account address (base58, 32-44 chars). */
export const isSolanaAddress = (v: string): boolean => {
  const s = v.trim();
  return s.length >= 32 && s.length <= 44 && B58.test(s);
};
const isSignature = (v: string) => v.length >= 64 && v.length <= 90 && B58.test(v);

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Trades below this are bot dust (fractions of a cent) that would bury the real tape. */
export const SOL_DUST_USD = 0.01;

/** `/txs/<mint>?dir=desc` -> trades of `mint`, oldest first, dust dropped. `quoteAmount` is the
 *  SOL leg (Jupiter's nativeVolume). Note: `traderAddress` is the FIRST signer, which for relayed
 *  trades is the relayer, not the user. */
export function parseJupTrades(json: unknown, mint: string): GtTrade[] | null {
  const txs = (json as any)?.txs;
  if (!Array.isArray(txs)) return null;
  const out: GtTrade[] = [];
  for (const t of txs) {
    if (String(t?.asset ?? "") !== mint) continue;
    const side = t?.type === "buy" ? "buy" : t?.type === "sell" ? "sell" : null;
    const time = Math.floor(Date.parse(String(t?.timestamp ?? "")) / 1000);
    const tokenAmount = num(t?.amount);
    const valueUsd = num(t?.usdVolume);
    if (!side || !Number.isFinite(time) || !(tokenAmount > 0) || valueUsd < SOL_DUST_USD) continue;
    const trader = String(t?.traderAddress ?? "");
    const txHash = String(t?.txHash ?? "");
    out.push({
      time,
      side,
      priceUsd: num(t?.usdPrice),
      tokenAmount,
      quoteAmount: num(t?.nativeVolume),
      valueUsd,
      trader: isSolanaAddress(trader) ? trader : "",
      txHash: isSignature(txHash) ? txHash : "",
    });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

/** The cursor Jupiter pages with: the last trade's actionId and time (that second is INCLUDED,
 *  so the caller de-duplicates by tx hash). */
export function jupNextPage(json: unknown): string | null {
  const txs = (json as any)?.txs;
  const next = (json as any)?.next;
  if (!Array.isArray(txs) || !txs.length || !next) return null;
  const ts = String(txs[txs.length - 1]?.timestamp ?? "");
  return Number.isFinite(Date.parse(ts)) ? `offset=${encodeURIComponent(String(next))}&offsetTs=${encodeURIComponent(ts)}` : null;
}

export interface JupAsset {
  name: string;
  symbol: string;
  decimals: number;
  icon: string;
  holderCount: number;
  totalSupply: number;
  website: string;
  twitter: string;
}

/** `/assets/search?query=<mint>` -> the asset whose id IS the mint (search can return others). */
export function parseJupAsset(json: unknown, mint: string): JupAsset | null {
  if (!Array.isArray(json)) return null;
  const a = json.find((x: any) => x?.id === mint);
  if (!a) return null;
  const url = (v: unknown) => {
    try {
      const u = new URL(String(v ?? ""));
      return u.protocol === "https:" || u.protocol === "http:" ? u.toString().slice(0, 500) : "";
    } catch {
      return "";
    }
  };
  return {
    name: String(a.name ?? "").slice(0, 120),
    symbol: String(a.symbol ?? "").slice(0, 32),
    decimals: Number.isInteger(a.decimals) ? a.decimals : 0,
    icon: url(a.icon),
    holderCount: num(a.holderCount),
    totalSupply: num(a.totalSupply),
    website: url(a.website),
    twitter: url(a.twitter),
  };
}
