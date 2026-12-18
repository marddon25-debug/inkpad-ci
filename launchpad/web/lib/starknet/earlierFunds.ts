// "Your earlier account still holds funds" (owner 2026-12-09): which Starknet accounts a Solana wallet bridged to, read
// from Layerswap's public explorer (keyless, by source wallet). Pure parts here; the route reads balances. Imports nothing.

export interface ExplorerSwap { swap?: { source_address?: string; destination_address?: string; destination_network?: { name?: string }; status?: string } }

const SOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const FELT = /^0x[0-9a-fA-F]{1,64}$/;
export const isSolanaAddress = (s: unknown): s is string => typeof s === "string" && SOL.test(s);

/** Starknet accounts this Solana wallet bridged to (completed swaps only), newest first, without `current` and without
 *  duplicates (addresses compared as numbers). At most `max`. */
export function bridgedAccounts(rows: unknown, source: string, current: string | null, max = 4): string[] {
  const list = Array.isArray((rows as { data?: unknown })?.data) ? (rows as { data: ExplorerSwap[] }).data : [];
  const cur = current && FELT.test(current) ? BigInt(current) : null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of list) {
    const s = r?.swap;
    if (!s || s.source_address !== source || s.status !== "completed" || s.destination_network?.name !== "STARKNET_MAINNET") continue;
    const d = s.destination_address;
    if (typeof d !== "string" || !FELT.test(d)) continue;
    const n = BigInt(d);
    if (cur !== null && n === cur) continue;
    const k = n.toString(16);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push("0x" + k.padStart(64, "0"));
    if (out.length >= max) break;
  }
  return out;
}

/** "9.95 USDC, 9.43 STRK, 108,005 STARKPAD": the holdings worth naming (a raw balance above zero), biggest first by USD
 *  where known, at most 4. Empty when nothing is held. */
export function holdingsLine(h: { symbol: string; amount: number; raw: string; usd?: number }[]): string {
  const held = h.filter((x) => { try { return BigInt(x.raw) > 0n; } catch { return false; } });
  held.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
  const fmt = (n: number) => (n >= 1000 ? Math.floor(n).toLocaleString("en-US") : n >= 1 ? n.toFixed(2).replace(/\.?0+$/, "") : n.toPrecision(3));
  return held.slice(0, 4).map((x) => `${fmt(x.amount)} ${x.symbol}`).join(", ");
}
