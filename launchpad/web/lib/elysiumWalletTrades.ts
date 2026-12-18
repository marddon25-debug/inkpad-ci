// One Elysium wallet's own trades on ANY launchpad (the ElysPad indexer: GET elyspad-api /api/wallet/<address>/trades),
// checked before use, for the profile's activity and the owner's P&L (2026-11-11: those only walked our own launches'
// tapes, so a wallet that traded Volta UNIPAD showed no activity at all). Pure, node-tested.
//   - trades: oldest first (average cost needs the order), only well-formed rows;
//   - tokens: the traded tokens' symbol/name and current price (unknown = null, never 0);
//   - complete / truncated / limit: the indexer's own words about how much it read; the page says "showing the latest N".

export interface WalletTrade { token: string; side: "buy" | "sell"; tokens: number; hype: number; usd: number | null; time: number; tx: string }
export interface WalletTradeMeta { symbol: string; name: string; decimals: number | null; priceHype: number | null; priceUsd: number | null }
export interface WalletTrades {
  trades: WalletTrade[];
  tokens: Map<string, WalletTradeMeta>;
  hypeUsd: number | null;
  complete: boolean;
  truncated: boolean;
  limit: number | null;
  /** false = the indexer does not serve the path (yet): nothing is known either way */
  available: boolean;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const pos = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const nonNeg = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

export function parseWalletTrades(d: unknown): WalletTrades {
  const o = (d && typeof d === "object" ? d : {}) as { trades?: unknown; tokens?: unknown; hypeUsd?: unknown; complete?: unknown; truncated?: unknown; limit?: unknown };
  if (!Array.isArray(o.trades)) throw new Error("elyspad-api: no trade list in the answer");
  const trades: WalletTrade[] = [];
  for (const r of o.trades) {
    if (!r || typeof r !== "object") continue;
    const x = r as Record<string, unknown>;
    const tokens = nonNeg(x.tokens), hype = nonNeg(x.hype), time = nonNeg(x.time);
    if (typeof x.token !== "string" || !ADDR.test(x.token) || (x.side !== "buy" && x.side !== "sell") || tokens === null || hype === null || time === null) continue;
    trades.push({ token: x.token.toLowerCase(), side: x.side, tokens, hype, usd: nonNeg(x.usd), time, tx: typeof x.tx === "string" ? x.tx : "" });
  }
  trades.sort((a, b) => a.time - b.time); // oldest first, whatever order arrived
  const meta = new Map<string, WalletTradeMeta>();
  if (o.tokens && typeof o.tokens === "object") {
    for (const [k, v] of Object.entries(o.tokens as Record<string, unknown>)) {
      if (!ADDR.test(k) || !v || typeof v !== "object") continue;
      const m = v as Record<string, unknown>;
      meta.set(k.toLowerCase(), {
        symbol: typeof m.symbol === "string" ? m.symbol : "",
        name: typeof m.name === "string" ? m.name : "",
        decimals: typeof m.decimals === "number" && Number.isInteger(m.decimals) ? m.decimals : null,
        priceHype: pos(m.priceHype),
        priceUsd: pos(m.priceUsd),
      });
    }
  }
  return {
    trades, tokens: meta, hypeUsd: pos(o.hypeUsd),
    complete: o.complete === true, truncated: o.truncated === true,
    limit: typeof o.limit === "number" && o.limit > 0 ? o.limit : null,
    available: true,
  };
}

/** The wallet's trades grouped per token (each oldest first), for tokens NOT in `skip` (lower-case: ours, already read). */
export function tradesByToken(t: WalletTrades, skip: ReadonlySet<string>): Map<string, WalletTrade[]> {
  const out = new Map<string, WalletTrade[]>();
  for (const x of t.trades) {
    if (skip.has(x.token)) continue;
    let l = out.get(x.token);
    if (!l) out.set(x.token, (l = []));
    l.push(x);
  }
  return out;
}

export type ChainRow = { chain: string; ok: boolean; truncated: boolean; otherLaunchpads?: { trades: number; latest: number | null; complete: boolean } | null; otherLaunchpadsUnread?: boolean };
/** Elysium's other-launchpad trades, in words (2026-11-11): how many were counted, "the latest N" when the indexer capped
 *  them, still being read, or not read at all (then those rows are missing, not absent). "" = nothing to say. */
export function otherLaunchpadsNote(chains: readonly ChainRow[]): string {
  const out: string[] = [];
  for (const c of chains) {
    if (c.otherLaunchpadsUnread) out.push("Other launchpads' trades did not read just now: those positions are missing, not closed.");
    const o = c.otherLaunchpads;
    if (o?.latest) out.push(`Other launchpads: showing the latest ${o.latest.toLocaleString("en-US")} trades.`);
    if (o && !o.complete) out.push("Other launchpads: older trades are still being read.");
  }
  return out.join(" ");
}
