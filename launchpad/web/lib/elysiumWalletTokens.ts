// The ElysPad indexer's per-wallet token list (GET elyspad-api /api/wallet/<address>/tokens), checked before use: only
// well-formed addresses, each once; `complete` only when the indexer says so in as many words. Pure, node-tested.
import { getAddress, type Address } from "viem";

export interface WalletTokens {
  tokens: Address[];
  /** the indexer has read this wallet's history back to the chain's start */
  complete: boolean;
  /** false = the indexer does not serve the path (yet): nothing is known either way */
  available: boolean;
  /** per token (lower-case), when the indexer sends them: its USD price and pool liquidity (for ranking; may be empty) */
  stats: Map<string, { priceUsd: number | null; liqUsd: number | null }>;
}

export function parseWalletTokens(d: unknown): WalletTokens {
  const o = (d && typeof d === "object" ? d : {}) as { tokens?: unknown; complete?: unknown };
  if (!Array.isArray(o.tokens)) throw new Error("elyspad-api: no token list in the answer");
  const seen = new Set<string>();
  const tokens: Address[] = [];
  for (const t of o.tokens) {
    if (typeof t !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(t)) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    tokens.push(getAddress(t));
  }
  const stats = new Map<string, { priceUsd: number | null; liqUsd: number | null }>();
  const raw = (o as { stats?: unknown }).stats;
  const pos = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(k) || !seen.has(k.toLowerCase()) || !v || typeof v !== "object") continue;
      const x = v as { priceUsd?: unknown; liqUsd?: unknown };
      stats.set(k.toLowerCase(), { priceUsd: pos(x.priceUsd), liqUsd: pos(x.liqUsd) });
    }
  }
  return { tokens, complete: o.complete === true, available: true, stats };
}
