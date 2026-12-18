"use client";
// The token page header's market strip: the same stats the Discover card shows (age, buys vs
// sells (the dev-holdings chip and the "Dev sold" flag left the strip, owner 2026-12-13; the holder book still tags DEV), the LP pair, the KYC badge, the Hot score), read
// from /api/token-stats - the cache the cards read, so a card and its page agree.
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { ageShort, isNewLaunch, type HotScore, type TokenStats } from "@/lib/tokenStats";
import { BuySellBar, DASH, PairLogo, money } from "./TokenStatsBits";
import { Check } from "./icons";

type Answer = { stats: TokenStats; hot: HotScore; kyc: boolean; createdAt: number };

/** The route's answer for an address that is no launch: final, so polling it again only repeats the 404. */
export const NOT_A_LAUNCH = "not a launch on this network";

export function useTokenStats(chain: string, address: string, enabled = true) {
  const url = enabled && chain && address ? withBase(`/api/token-stats?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}`) : null;
  const [gone, setGone] = useState<string | null>(null);
  const q = usePoll<Answer>(url && gone !== url ? url : null, { every: 30_000 });
  useEffect(() => { if (url && q.error === NOT_A_LAUNCH) setGone(url); }, [url, q.error]);
  return q;
}

export function TokenMarketStrip({ chain, address, kyc, enabled = true, liquidity = true, stacked = false }: { chain: string; address: string; kyc?: boolean; creator?: string | null; enabled?: boolean;
  /** a narrow card (the terminal side column): the buys/sells bar on its own full-width row, the chips below it (owner
   *  2026-12-13: side by side squeezed the bar under the chips) */
  stacked?: boolean; /** false where a Liquidity tile already shows it (the token page) */ liquidity?: boolean }) {
  const q = useTokenStats(chain, address, enabled);
  const a = q.data && "stats" in q.data ? q.data : null;
  const s = a?.stats ?? null;
  const now = Math.floor(Date.now() / 1000);
  const created = a?.createdAt || s?.createdAt || 0;
  const age = ageShort(created, now);
  const liq = money(s, s?.liquidityUsd, s?.liquidityBase, s?.why.liquidity);
  const showKyc = kyc || a?.kyc;
  return (
    <div className={stacked ? "relative mt-3 grid gap-3" : "relative mt-3 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-center"}>
      <BuySellBar s={q.error && !s ? { ...emptyStats, why: { txns: "Market stats did not load." } } : s} className={stacked ? "w-full" : "max-w-md"} />
      <div className={stacked ? "flex flex-wrap items-center gap-1.5" : "flex flex-wrap items-center gap-1.5 sm:justify-end"}>
        {showKyc && <span className="chip-ok" title="The team passed the platform's KYC review"><Check size={11} /> KYC</span>}
        <span className="chip-mut" title={created ? `Launched ${new Date(created * 1000).toLocaleString("en-US")}` : s?.why.age || "Launch time not available."}>age {age || DASH}</span>
        {isNewLaunch(created, now) && <span className="chip-new">New</span>}
        {liquidity && (
          <span className="chip-mut" title={liq.known && s ? `Liquidity paired with ${s.pair.symbol}. ${liq.title}` : liq.title}>
            <PairLogo s={s} size={12} /> Liquidity {liq.text}
          </span>
        )}
        {a?.hot && a.hot.score !== null && (
          <span className="chip-hot" title={`Hot score ${a.hot.score} of 100${a.hot.penalties.length ? ` (cut by: ${a.hot.penalties.map((p) => p.note).join("; ")})` : ""}. Formula in lib/tokenStats.ts.`}>hot {a.hot.score.toFixed(0)}</span>
        )}
      </div>
    </div>
  );
}

const emptyStats: TokenStats = {
  at: 0, source: "", quoteUsd: null, quoteSymbol: "", pair: { symbol: "", address: "", logo: "" },
  liquidityUsd: null, liquidityBase: null, volume24hUsd: null, volume24hBase: null, vol1hUsd: null, vol1hBase: null,
  buys24h: null, sells24h: null, buyers24h: null, newBuyers6h: null, lastTradeAt: null, holders: null, topHolderPct: null,
  devHoldsBps: null, devSold: null, devWallets: 1, createdAt: null, why: {},
};
