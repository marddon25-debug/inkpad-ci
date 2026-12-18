"use client";
// The connected wallet's position in this token, one glanceable row above the trade box (owner 2026-12-14: "when
// connecting wallet, it needs to show us pnl for that token if am a holder of it, needs to happen for everyone"). Shows
// for every connected wallet that holds the token or traded it: balance and its value now, average cost, unrealized and
// realized P&L in $ and %. Figures: lib/starknet/myPosition.ts, from LANDED trades only.
//   balance  the page's one balance read (useSnFastBalances, the same entry the swap box and WalletProbe use): no read of its own
//   trades   the wallet's rows of the token's stored tape (/api/starknet/holder-book?wallet=, built once per wallet + token
//            until the tape changes): asked when the wallet connects and again when its balance moves (one of its trades
//            landed), never on a timer. A curve token page passes its own loaded pad trades instead (no read at all).
// Tokens with no known cost (received by transfer, airdropped, bought before the stored history) are valued, never in the P&L.
import { useEffect, useMemo, useRef, useState } from "react";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { useSnFastBalances } from "@/lib/client/snFastBalance";
import { tokKey } from "@/lib/client/snFastCore";
import { withBase } from "@/lib/basePath";
import { canonical } from "@/lib/devWallets";
import { fmtCompact, fmtPct, fmtPrice, fmtUsd } from "@/lib/format";
import { myPosition, showPosition, type PositionTrade } from "@/lib/starknet/myPosition";
import dynamic from "next/dynamic";
// (the share sheet and its canvas code load only when Share is tapped)
const PnlShareSheet = dynamic(() => import("./PnlShareSheet").then((m) => m.PnlShareSheet), { ssr: false });

type Wire = { trades?: { time: number; side: "buy" | "sell"; tokenAmount: number; valueUsd: number | null; txHash?: string }[]; full?: boolean };
type Own = PositionTrade & { txHash?: string; trader?: string };

const tone = (n: number | null) => (n === null ? "text-mut" : n > 0 ? "text-[#4ADE80]" : n < 0 ? "text-[#F87171]" : "text-fg");
const signed = (n: number | null) => (n === null ? "-" : `${n > 0 ? "+" : ""}${fmtUsd(n)}`);

export function MyPositionRow({ token, decimals, priceUsd, symbol, localTrades, server = true }: {
  token: string;
  decimals: number;
  priceUsd: number;
  symbol: string;
  /** the page's own loaded trades of this token (any wallet; filtered here by trader), e.g. the curve pad's */
  localTrades?: readonly Own[];
  /** read the wallet's rows of the stored Ekubo tape (the terminal; a migrated curve token) */
  server?: boolean;
}) {
  const { address } = useStarknetWallet();
  const me = address ? canonical(address) : "";
  const live = useSnFastBalances(address || null, [token]);
  const raw = live.value && canonical(live.value.owner) === me ? live.value.raws[tokKey(token)] : undefined;
  const balance = raw === undefined || raw === null ? null : Number(BigInt(raw)) / 10 ** decimals;

  // the wallet's stored trades: on connect, and after its balance moved (a trade of its own landed; the store gets the
  // row within seconds of the block, so once more a little later)
  const [stored, setStored] = useState<Own[] | null>(null);
  const [bump, setBump] = useState(0);
  const lastRaw = useRef<string | null | undefined>(undefined);
  const [sharing, setSharing] = useState(false);
  useEffect(() => {
    if (lastRaw.current !== undefined && raw !== undefined && raw !== lastRaw.current) {
      const a = setTimeout(() => setBump((b) => b + 1), 1_500);
      const b = setTimeout(() => setBump((x) => x + 1), 8_000);
      lastRaw.current = raw;
      return () => { clearTimeout(a); clearTimeout(b); };
    }
    if (raw !== undefined) lastRaw.current = raw;
  }, [raw]);
  useEffect(() => { setStored(null); lastRaw.current = undefined; }, [me, token]);
  useEffect(() => {
    if (!server || !me) return;
    const ctl = new AbortController();
    fetch(withBase(`/api/starknet/holder-book?token=${token}&wallet=${me}&v=${bump}`), { signal: ctl.signal })
      .then((r) => (r.ok ? (r.json() as Promise<Wire>) : null))
      .then((j) => { if (j && Array.isArray(j.trades)) setStored(j.trades); })
      .catch(() => {});
    return () => ctl.abort();
  }, [server, me, token, bump]);

  const trades = useMemo(() => {
    const mine = (localTrades ?? []).filter((t) => t.trader && canonical(t.trader) === me);
    const all = [...mine, ...(stored ?? [])];
    const seen = new Set<string>();
    return all.filter((t) => { const k = `${t.txHash ?? `${t.time}:${t.tokenAmount}`}:${t.side}`; if (seen.has(k)) return false; seen.add(k); return true; });
  }, [localTrades, stored, me]);

  if (!me) return null;
  const waiting = balance === null || (server && stored === null);
  const p = myPosition(trades, balance, priceUsd);
  if (!waiting && !showPosition(p)) return null;
  const pnl = p.balance !== null && p.balance > 0 ? p.unrealizedUsd : p.totalUsd;
  const pnlPct = p.balance !== null && p.balance > 0 ? p.unrealizedPct : p.totalPct;
  const title = [
    `Balance ${p.balance === null ? "-" : fmtCompact(p.balance)} ${symbol}, worth ${fmtUsd(p.valueUsd)}`,
    `Average cost ${p.avgCostUsd === null ? "-" : `$${fmtPrice(p.avgCostUsd)}`} per token (cost ${fmtUsd(p.costUsd)})`,
    `Unrealized ${signed(p.unrealizedUsd)} (${fmtPct(p.unrealizedPct, { sign: true })})`,
    `Realized ${signed(p.realizedUsd)}; total ${signed(p.totalUsd)} (${fmtPct(p.totalPct, { sign: true })}) on ${fmtUsd(p.investedUsd)} bought`,
    p.noCostTokens > 0 ? `${fmtCompact(p.noCostTokens)} ${symbol} with no known cost (received, or bought before the stored history): valued, not in the P&L` : "",
    "From landed trades only.",
  ].filter(Boolean).join("\n");
  return (
    <div className="mb-3 flex min-h-11 items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2 text-[12px]" title={title} data-my-position aria-live="polite">
      <div className="min-w-0 flex-1 leading-tight">
        <div className="text-[10px] uppercase tracking-wide text-mut">Your position</div>
        <div className="num truncate">
          {waiting && p.balance === null ? <span className="text-mut">Reading…</span> : <>
            <span className="text-fg">{p.balance === null ? "-" : fmtCompact(p.balance)}</span> <span className="text-mut">{symbol}</span>
            <span className="text-mut"> · </span><span>{fmtUsd(p.valueUsd)}</span>
            <span className="text-mut max-[380px]:hidden"> · avg {p.avgCostUsd === null ? "-" : `$${fmtPrice(p.avgCostUsd)}`}</span>
          </>}
        </div>
      </div>
      <div className="shrink-0 text-right leading-tight">
        <div className="text-[10px] uppercase tracking-wide text-mut">{p.balance !== null && p.balance > 0 ? "PnL" : "Total PnL"}</div>
        <div className={`num font-semibold ${tone(pnl)}`}>{signed(pnl)} <span className="text-[11px] font-normal">{fmtPct(pnlPct, { sign: true })}</span></div>
      </div>
      <div className="shrink-0 text-right leading-tight max-sm:hidden">
        <div className="text-[10px] uppercase tracking-wide text-mut">Realized</div>
        <div className={`num ${tone(p.realizedUsd)}`}>{signed(p.realizedUsd)}</div>
      </div>
      {/* share the P&L as a picture with the wallet's referral link (only once there is a P&L to show) */}
      {!waiting && pnl !== null && (
        <button type="button" onClick={() => setSharing(true)} className="shrink-0 rounded-lg border border-white/10 px-2.5 py-1.5 text-[11.5px] font-semibold text-fg transition hover:border-white/25 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3" data-my-position-share aria-label="Share your PnL">Share</button>
      )}
      {sharing && address && (
        <PnlShareSheet token={token} address={address} onClose={() => setSharing(false)}
          data={{ symbol, held: p.balance !== null && p.balance > 0, pnlUsd: pnl, pnlPct, valueUsd: p.valueUsd, avgCostUsd: p.avgCostUsd, priceUsd: priceUsd > 0 ? priceUsd : null, realizedUsd: p.realizedUsd }} />
      )}
    </div>
  );
}
