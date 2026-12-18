"use client";
// /starknet/curve/<token> - a STARKPad bonding-curve token: curve progress, chart and trades from the
// pad's own events, holders, buy/sell on the curve (Ekubo routes after graduation), creator rewards
// and community claims.
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useChartRate } from "@/lib/client/useChartRate";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft } from "@/components/icons";
import { Skeleton } from "@/components/ui";
import { fromCurveTrades } from "@/lib/chartAdapters";
import { useDevSet } from "@/lib/client/chartData";
import { canonical } from "@/lib/devWallets";
import { SwapBox } from "@/components/starknet/SwapBox";
import { setStarkpadTitle } from "@/components/starknet/StarkpadTheme";
import { CurveTrade } from "@/components/starknet/curve/CurveTrade";
import { CurveCommunity } from "@/components/starknet/curve/CurveCommunity";
import { CreatorFeesStarknet } from "@/components/fees/CreatorFeesStarknet";
import { DevPanel } from "@/components/starknet/DevPanel";
import { LaunchStagePanel } from "@/components/starknet/LaunchStagePanel";
import { BulkBuy } from "@/components/starknet/curve/BulkBuy";
import { PremiumFreeList } from "@/components/starknet/curve/PremiumFree";
import { MaxWalletBadge, MaxWalletTokenLine, badgeBpsOf } from "@/components/starknet/curve/MaxWallet";
import type { MaxWalletWire } from "@/lib/starknet/maxWallet";
import { SnOrdersCard } from "@/components/starknet/orders/SnOrdersCard";
import { MyPositionRow } from "@/components/starknet/MyPositionRow";
import { FavoriteButton } from "@/components/starknet/FavoriteButton";
import { useChartLines } from "@/lib/client/chartLines";
import { SnComments } from "@/components/starknet/SnComments";
import { CurveProfile } from "@/components/starknet/curve/CurveProfile";
import { usePoll } from "@/lib/client/poll";
import { useLiveTrades, type OptimisticTrade } from "@/lib/client/liveTrades";
import { SyncChip } from "@/components/SyncChip";
import type { TradeHistory } from "@/lib/tradeHistory";
import { withBase } from "@/lib/basePath";
import { fmtAmount, fmtPct, fmtPrice, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from "@/lib/format";
import { fmtUnits } from "@/lib/client/starknetTx";
import { voyager } from "@/lib/starknet/constants";
import { snAddress } from "@/lib/starknet/encode";
import { TokenAvatar } from "@/components/TokenAvatar";
import { StarkpadBadge } from "@/components/starknet/StarkpadBadge";

const NO_TRADES: never[] = [];
/** This page's own just-broadcast trade, in the pad's trade shape. */
const optimisticRow = (t: OptimisticTrade): Trade => {
  const raw = (v: number, dp: number) => BigInt(Math.max(0, Math.round(v * 10 ** Math.min(dp, 9)))) * 10n ** BigInt(Math.max(0, dp - 9));
  return { tx: t.txHash, block: 0, time: t.time, user: t.trader, recipient: t.trader, isBuy: t.side === "buy", quote: String(raw(t.baseAmount, 18)), tokens: String(raw(t.tokenAmount, 6)), priceQuote: t.priceBase };
};
/** Back to the board + the watchlist star: the same row loading, on a read error and loaded (thumb-sized star). */
function TopRow({ token, symbol }: { token: string; symbol?: string }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2" data-curve-top>
      <Link href="/starknet#board" className="inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc"><ArrowLeft size={14} /> STARKPad</Link>
      <FavoriteButton token={token} symbol={symbol || undefined} />
    </div>
  );
}
const PriceChart = dynamic(() => import("@/components/PriceChart").then((m) => m.PriceChart), { ssr: false, loading: () => <Skeleton className="h-[338px] rounded-xl" /> });

interface Trade { tx: string; block: number; time: number; user: string; recipient: string; isBuy: boolean; quote: string; tokens: string; priceQuote: number }
interface Page {
  token: string; name: string; symbol: string; block: number;
  launch: { creator: string; launcher: string; createdAt: number; launchFeeBps: number; launchFeeWindow: number; maxBuyTokens: string; maxBuyWindow: number; allowlistWindow: number; allowlistCount: number; protocolFeeBps: number; creatorFeeBps: number; lpCreatorShareBps: number; initialVirtualQuote: string; lpPositionId: number };
  curve: { realQuoteReserves: string; realTokenReserves: string; migrated: boolean };
  progress: number; priceUsd: number; mcapUsd: number; strkUsd: number; openUsd: number; gradUsd: number; raiseStrk: number; openingPct: number;
  pool: { token0: string; token1: string; fee: string; tickSpacing: number; extension: string } | null;
  /** Pad v2: STARKPad's fee on every trade, on chain (now / at launch, bps) and the pool fee. */
  onchainFee?: { platformBps: number; launchPlatformBps: number; poolFeeBps: number } | null;
  /** Pad v3: the share of supply UniPad was paid in the launch transaction (null: none, pads v1/v2). */
  platformSupply?: { bps: number; to: string; amount: string; pct: number } | null;
  /** Pad v4: the launch's premium-free list (`list` null = unread: shown as "-"); null / absent off v4. */
  premiumFree?: { list: string[] | null } | null;
  /** Pad v4: the tiered max wallet (absent: no rule; null: unread, shown as "-"). Over after graduation. */
  maxWallet?: MaxWalletWire | null;
  trades: Trade[]; pad: string; chainNow?: number;
  /** the trade store's coverage of the pad's trades (lib/tradeHistory.ts) */
  syncing?: boolean; history?: TradeHistory;
}
interface Holders { holders: { address: string; raw: string; label: string }[]; count: number; complete: boolean }

export default function CurveTokenPage() {
  const { token: param } = useParams<{ token: string }>();
  const token = snAddress(param ?? "");
  const orderLines = useChartLines(token || null);
  const [bump, setBump] = useState(0);
  // The whole page every 10 s; its newest trades through the 3 s live poll (only the pad's events
  // from the newest trade's block, lib/client/liveTrades), so a buy or sell shows in seconds.
  const q = usePoll<Page>(token ? withBase(`/api/starknet/curve?token=${token}${bump ? `&r=${bump}` : ""}`) : null, { every: 10_000 }); // (same URL as the panels: one shared read)
  const page = q.data;
  const fromBlock = useRef(0);
  const havePage = !!page;
  const liveUrl = useMemo(() => (token && havePage ? () => withBase(`/api/starknet/curve?trades=${token}&from=${fromBlock.current}`) : null), [token, havePage]);
  // Every 1.5 s (Starknet pre-confirms in about a second); this page's own trades show at broadcast
  // (optimistic, block 0 so they never move the live cursor) and are replaced by the indexed ones.
  const live = useLiveTrades<Trade>({ url: liveUrl, base: page?.trades ?? NO_TRADES, key: (t) => `${t.tx}:${t.tokens}:${t.recipient}`, time: (t) => t.time, every: 1_500, optimisticToken: token || undefined, optimisticMap: optimisticRow });
  fromBlock.current = live.trades.reduce((m, t) => Math.max(m, t.block), page?.block ?? 0);
  // (the page lists newest first)
  const d = useMemo(() => (page ? { ...page, trades: [...live.trades].reverse() } : null), [page, live.trades]);
  // Holders: re-read about 1 s after each new trade (any wallet's), and every 30 s otherwise.
  const tradeCount = live.trades.filter((t) => t.block > 0).length;
  const [hBump, setHBump] = useState(0);
  const seenCount = useRef(0);
  useEffect(() => {
    if (!tradeCount) return;
    if (!seenCount.current) { seenCount.current = tradeCount; return; }
    if (tradeCount === seenCount.current) return;
    seenCount.current = tradeCount;
    const t = setTimeout(() => setHBump((b) => b + 1), 1_000);
    return () => clearTimeout(t);
  }, [tradeCount]);
  const hq = usePoll<Holders>(d ? withBase(`/api/starknet/curve?holders=${token}&from=${d.block}&r=${bump}.${hBump}`) : null, { every: 30_000 });
  // (a re-read keeps the list on screen until the new one lands: no skeleton flash after every trade)
  const lastHolders = useRef<Holders | null>(null);
  if (hq.data) lastHolders.current = hq.data;
  const holders = hq.data ?? lastHolders.current;
  useEffect(() => { if (d?.symbol) setStarkpadTitle(`$${d.symbol} on its bonding curve - STARKPad`); return () => setStarkpadTitle(""); }, [d?.symbol]);
  // The pad's own trades (newest first from the API): USD at STRK's current price (STRK when that
  // price is unread). PriceChart builds every timeframe from them and marks each buy / sell.
  const usd = !!d && d.strkUsd > 0;
  const strkUsd = useChartRate(d?.strkUsd ?? 0, param);
  const chartTrades = useMemo(() => (d ? fromCurveTrades(d.trades, strkUsd > 0 ? strkUsd : 1, strkUsd) : []), [d, strkUsd]);
  // the connected wallet's position: from the pad's LANDED trades only (block 0 = this page's just-sent row, never counted)
  const posTrades = useMemo(() => (d ? d.trades.filter((t) => t.block > 0).map((t) => ({ txHash: t.tx, trader: t.isBuy ? t.recipient : t.user, time: t.time, side: (t.isBuy ? "buy" : "sell") as "buy" | "sell", tokenAmount: Number(BigInt(t.tokens)) / 1e6, valueUsd: d.strkUsd > 0 ? (Number(BigInt(t.quote)) / 1e18) * d.strkUsd : null })) : []), [d]);
  const devs = useDevSet(d ? "starknet" : null, d?.token, [d?.launch.creator, d?.launch.launcher]);
  const refresh = () => { live.kick(true); setBump((b) => b + 1); };

  if (!token) return <p className="py-10 text-center text-sm text-mut">Not a Starknet address.</p>;
  if (!d) return (
    <div className="mx-auto w-full max-w-[1080px]">
      <TopRow token={token} />
      {q.error ? <p className="py-10 text-center text-sm text-mut">{q.error}. <Link href="/starknet#board" className="text-acc hover:underline">Open the board</Link></p> : <Skeleton className="h-64 rounded-2xl" />}
    </div>
  );
  const l = d.launch;
  // the chain's clock decides the launch windows, not this device's
  const now = d.chainNow ?? Math.floor(Date.now() / 1000);
  const rules = [
    l.launchFeeBps ? `Anti-snipe: ${l.launchFeeBps / 100}% premium falling to 0 over ${Math.round(l.launchFeeWindow / 60)} min${now < l.createdAt + l.launchFeeWindow ? " (on now)" : ""}` : "",
    BigInt(l.maxBuyTokens) > 0n ? `Max buy ${fmtUnits(l.maxBuyTokens, 6, 0)} per wallet for ${Math.round(l.maxBuyWindow / 60)} min${now < l.createdAt + l.maxBuyWindow ? " (on now)" : ""}` : "",
    l.allowlistWindow ? `Allowlist (${l.allowlistCount} wallets) for ${Math.round(l.allowlistWindow / 60)} min${now < l.createdAt + l.allowlistWindow ? " (on now)" : ""}` : "",
  ].filter(Boolean);
  return (
    <div className="mx-auto w-full max-w-[1080px]">
      <TopRow token={d.token} symbol={d.symbol} />
      <header className="glass mb-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <StarkpadBadge on size={48}><TokenAvatar symbol={d.symbol} address={d.token} size={48} square /></StarkpadBadge>
            <div>
              <h1 className="font-display text-2xl font-semibold">{d.name} <span className="text-mut">${d.symbol}</span> <MaxWalletBadge bps={badgeBpsOf(d.maxWallet)} className="align-middle" /></h1>
              <p className="text-xs text-mut"><a href={voyager("contract", d.token)} target="_blank" rel="noreferrer" className="hover:text-fg">{shortAddr(d.token)}</a> · by {shortAddr(l.launcher)} · {timeAgo(l.createdAt)}</p>
            </div>
          </div>
          <div className="text-right">
            {/* mcapUsd is the curve's spot x supply x STRK's USD price: with no STRK price it is 0, not a measurement. */}
            <p className="num font-display text-2xl font-semibold">{d.strkUsd > 0 ? fmtUsdCompact(d.mcapUsd) : "USD price unavailable"}</p>
            <p className="num text-xs text-mut">{fmtPrice(d.priceUsd)} · market cap</p>
          </div>
        </div>
        <div className="mt-4">
          <div className="mb-1 flex justify-between text-[11px] text-mut">
            <span>{d.curve.migrated ? "Graduated: liquidity locked on Ekubo forever" : `Bonding curve ${fmtPct(d.progress * 100, { dp: 1 })} · graduates at ${d.strkUsd > 0 ? fmtUsdCompact(d.gradUsd) : "(USD price unavailable)"}`}</span>
            <span className="num">{fmtUnits(d.curve.realQuoteReserves, 18, 0)} / {fmtAmount(Math.round(d.raiseStrk))} STRK</span>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-white/[0.06]" role="progressbar" aria-valuenow={Math.round(d.progress * 100)} aria-valuemin={0} aria-valuemax={100} aria-label="Progress to graduation">
            <span className="block h-full rounded-full" style={{ width: `${Math.max(1, d.progress * 100)}%`, background: d.curve.migrated ? "#3ee08f" : "linear-gradient(90deg,#EC796B,#F4A48B)" }} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
          {[`Opened at ${fmtUsdCompact(d.openUsd)}`, d.onchainFee ? `Every trade, on any app: ${d.onchainFee.platformBps / 100}% platform + ${l.creatorFeeBps / 100}% creator on the curve; ${d.onchainFee.poolFeeBps / 100}% pool fee after graduation (${d.onchainFee.platformBps / 100}% platform, ${(d.onchainFee.poolFeeBps - d.onchainFee.platformBps) / 100}% creator)${d.onchainFee.launchPlatformBps > d.onchainFee.platformBps ? ` · lowered from ${d.onchainFee.launchPlatformBps / 100}%` : ""}` : `Fees ${l.protocolFeeBps / 100}% + ${l.creatorFeeBps / 100}% creator`, ...(d.openingPct > 0 ? [`Bought by the creator's wallet (dev + bundle): ${d.openingPct}%`] : ["No creator buys"]), ...(d.platformSupply && d.platformSupply.bps > 0 ? [`${d.platformSupply.pct}% of supply went to STARKPad at launch`] : []), ...rules, "No owner, no mint"].map((t) => (
            <span key={t} className="rounded-full border border-white/[0.08] px-2.5 py-1 text-mut">{t}</span>
          ))}
        </div>
        {"maxWallet" in d && <div className="mt-2"><MaxWalletTokenLine wire={d.maxWallet} strkUsd={d.strkUsd} /></div>}
        {d.premiumFree && l.launchFeeBps > 0 && <PremiumFreeList list={d.premiumFree.list} createdAt={l.createdAt} secs={l.launchFeeWindow} chainNow={d.chainNow} />}
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <section className="glass p-3">
            {chartTrades.length ? <PriceChart markerLines={orderLines.lines} onLineMove={orderLines.move} onLineCancel={orderLines.cancel} lineTools={orderLines.tools} onLineAdd={orderLines.add} trades={chartTrades} dev={devs} creator={d.launch.creator} usd={usd} quote={usd ? { symbol: "STRK", usd: strkUsd } : null} prefer="candle" supply={1_000_000_000} defaultMode="mcap" /> : <p className="py-16 text-center text-sm text-mut">{d.syncing ? "Reading this launch's trades…" : "No trades yet: the chart starts with the first buy."}</p>}
          </section>
          <section className="glass p-4">
            <h2 className="mb-2 flex items-center gap-2 font-display text-base font-semibold">Trades <SyncChip history={d.history} syncing={d.syncing} /></h2>
            {d.trades.length === 0 ? <p className="text-sm text-mut">{d.syncing ? "Reading this launch's trades…" : "No trades yet."}</p> : (
              <div className="overflow-x-auto">
                <table className="w-full text-[12px]">
                  <thead className="text-left text-mut"><tr><th className="py-1 font-normal">Time</th><th className="font-normal">Side</th><th className="text-right font-normal">STRK</th><th className="text-right font-normal">${d.symbol}</th><th className="text-right font-normal">Wallet</th></tr></thead>
                  <tbody>
                    {d.trades.slice(0, 60).map((t) => (
                      <tr key={`${t.tx}:${t.tokens}:${t.recipient}`} className="border-t border-white/[0.05]">
                        <td className="py-1 text-mut"><a href={voyager("tx", t.tx)} target="_blank" rel="noreferrer" className="hover:text-fg">{timeAgo(t.time)}</a></td>
                        <td className={t.isBuy ? "text-[#3ee08f]" : "text-danger"}>{t.isBuy ? "Buy" : "Sell"}</td>
                        <td className="num text-right">{fmtUnits(t.quote, 18, 2)}</td>
                        <td className="num text-right">{fmtUnits(t.tokens, 6, 0)}</td>
                        <td className="num text-right text-mut">{devs.has(canonical(t.isBuy ? t.recipient : t.user)) && <InsiderTag who={t.isBuy ? t.recipient : t.user} creator={l.creator} launcher={l.launcher} sell={!t.isBuy} />}{shortAddr(t.isBuy ? t.recipient : t.user)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <section className="glass p-4">
            <h2 className="mb-2 font-display text-base font-semibold">Holders {holders ? <span className="text-sm font-normal text-mut">{holders.count}</span> : null}</h2>
            {!holders && hq.error ? <p role="alert" className="py-4 text-center text-sm text-mut">Couldn&apos;t read the holders. Retrying…</p>
              : !holders ? <Skeleton className="h-24 rounded-xl" />
              : !holders.holders.length ? <p className="py-4 text-center text-sm text-mut">No holders yet.</p> : (
              <ul className="space-y-1 text-[12px]">
                {holders.holders.slice(0, 25).map((h) => (
                  <li key={h.address} className="flex justify-between gap-3">
                    <a href={voyager("contract", h.address)} target="_blank" rel="noreferrer" className="num text-mut hover:text-fg">{devs.has(canonical(h.address)) && <InsiderTag who={h.address} creator={l.creator} launcher={l.launcher} />}{h.label ? <span className="text-fg">{h.label}</span> : shortAddr(h.address)}</a>
                    <span className="num">{(Number(BigInt(h.raw) * 10_000n / 1_000_000_000_000_000n) / 100).toFixed(2)}%</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
        <aside className="space-y-4" id="trade">
          <MyPositionRow token={d.token} decimals={6} symbol={d.symbol || "TOKEN"} priceUsd={d.priceUsd} localTrades={posTrades} server={d.curve.migrated} />
          {d.curve.migrated ? (
            <div className="space-y-2">
              <SwapBox token={{ address: d.token, symbol: d.symbol || "TOKEN", name: d.name, decimals: 6 }} onDone={refresh} />
              <Link prefetch={false} href={`/terminal/${d.token}?chain=starknet`} className="block text-center text-xs text-mut hover:text-fg">Full Ekubo market page</Link>
            </div>
          ) : (
            <CurveTrade token={d.token} symbol={d.symbol || "TOKEN"} onDone={refresh} />
          )}
          <LaunchStagePanel token={d.token} />
          <Suspense fallback={null}><SnOrdersCard token={d.token} symbol={d.symbol || "TOKEN"} decimals={6} route={d.curve.migrated ? "swap" : "curve"} collapsible buyNotice={!d.curve.migrated && "maxWallet" in d ? <MaxWalletTokenLine wire={d.maxWallet} strkUsd={d.strkUsd} /> : undefined} /></Suspense>
          {/* the trade + order cards first: everything to act with in view without scrolling (owner 2026-12-06) */}
          <CurveProfile token={d.token} creator={d.launch.creator} symbol={d.symbol || "TOKEN"} />
          <DevPanel token={d.token} />
          <CreatorFeesStarknet token={d.token} />
          <CurveCommunity token={d.token} symbol={d.symbol || "TOKEN"} onDone={refresh} />
          <BulkBuy token={d.token} />
          <Link prefetch={false} href={`/starknet/bundle?token=${d.token}`} className="glass block px-4 py-3 text-center text-xs text-mut hover:text-fg" data-curve-bundle-desk>Bundle desk: buy, sell and collect with your own wallets</Link>
          <SnComments token={d.token} />
          <p className="text-center text-[10.5px] text-mut">Price {d.priceUsd > 0 ? `$${fmtPrice(d.priceUsd)}` : "-"} · STRK {d.strkUsd > 0 ? `$${fmtPrice(d.strkUsd)}` : "-"} · pad <a href={voyager("contract", d.pad)} target="_blank" rel="noreferrer" className="hover:text-fg">{shortAddr(d.pad)}</a></p>
        </aside>
      </div>
    </div>
  );
}

/** Insider disclosure, as on every UniPad token: the creator says DEV, wallets the creator paid for say BUNDLE. */
function InsiderTag({ who, creator, launcher, sell }: { who: string; creator: string; launcher: string; sell?: boolean }) {
  const c = canonical(who);
  const own = c === canonical(creator), launched = c === canonical(launcher);
  if (!(own || launched)) return <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-white/35 align-middle" title="Linked to the launch: received tokens in the launch transaction (an allocation or airdrop), was funded by the creator, or traded in the same transaction as the creator" aria-label="Linked wallet" />;
  return <span className={`mr-1 rounded px-1 text-[10px] font-bold ${sell ? "bg-down/15 text-down" : "bg-warn/15 text-warn"}`} title={own ? "The token's creator" : "The wallet that launched this token"}>DEV</span>;
}
