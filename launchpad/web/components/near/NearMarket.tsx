"use client";
// The market page of an UniPad NEAR token (/near/<token>?chain=near-testnet). Everything comes
// from the token account's own views: market_info (fixed at launch), market_state (curve, fees,
// graduation), quote_buy / quote_sell / buy_terms for the connected account (registration and
// anti-snipe premium included, so a quote is what a buy would meet), holders and the trades
// (FastNEAR's indexed history through /api/near/trades, else the market's recent_trades ring).
// Amounts stay BigInt end to end; "Max" on a sell is the exact balance. The last good read stays
// on screen when a refresh fails. Each trade reports what executed, from the transaction's own
// trade event, not what was quoted.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChartRate } from "@/lib/client/useChartRate";
import Link from "next/link";
import dynamic from "next/dynamic";
import clsx from "clsx";
import { isNearMarketAccount, nearExplorerUrl, type NearConfig } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import {
  HOLDER_STORAGE_DEPOSIT, VIRTUAL_TOKEN, buyTx, claimFeesTx, continueGraduationTx, curveRaise, explainNearError, formatNear, formatUnits,
  linearDecay, mcapNear, outcomeHash, outcomeLogs, parseUnits, priceNear, readBuyTerms, readFtBalance, readHolders, readMarketInfo, readMarketState,
  readQuoteBuy, readQuoteSell, readRecentTrades, readStorageBalance, sellTx, toPlain, withSlippage, isAccountId, reservesOf, TOTAL_SUPPLY,
  nearFees, feeDisclosure, levyOn, readRefReturn, refBuyMin, refBuyTxs, refSellMin, refSellTx, shareDisclosure, shareSplit, allocDisclosure,
  type NearBuyQuote, type NearBuyTerms, type NearHolder, type NearMarketInfo, type NearMarketState, type NearSellQuote,
} from "@/lib/near/padNear";
import { fetchTradeHistory, mergeTrades, tradeFromJson, tradeNearGross, tradesFromLogs, tradesFromRing, type NearTrade } from "@/lib/near/events";
import { fromNearTrades } from "@/lib/chartAdapters";
import { useNearBalance, useNearWallet, type NearWalletState } from "@/lib/near/wallet";
import { useNativeUsd, usd, liveUsd } from "@/components/dev/devUi";
import { fmtPrice } from "@/lib/format";
import { NearAccountBar, NearConnectList, NearNotLive, NearSpinner, pct, shortNear } from "./NearWallet";
import { ago, iconSrc } from "./NearFeed";
import { NearRewards } from "./NearRewards";
import { nearLive } from "@/lib/chains";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import { initialProgress, maxBuyProblem, planBundle, runBundleChunks, supplyShares, walletStatuses, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { NEAR_BUNDLE_CAPACITY, NEAR_CHUNK_FEE, NEAR_CHUNK_GAS_HOLD, execBulkChunk, projectBulk, recipientsProblem } from "@/lib/near/bundle";
import { appFeeOf, APP_SWAP_FEE_BPS, APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { atomicAppFeeBps, bulkAppFee, nearFeeRecipient, nearFeeTransferTx, refBuySplit, refSellFee, wnearFeeTx, wnearProceeds } from "@/lib/near/appFee";
import { newNearBurner } from "@/lib/near/burner";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";
import { TradeSummary, type FeePart, type FeeExtra } from "@/components/TradeSummary";

const PriceChart = dynamic(() => import("@/components/PriceChart").then((m) => m.PriceChart), {
  ssr: false,
  loading: () => <div className="skeleton h-64 rounded-lg" />,
});

const SLIPPAGE = [50, 100, 200, 500];
/** A custom slippage from the gear, kept inside 0.01% to 50%. */
const clampSlip = (bps: number) => Math.min(5_000, Math.max(1, Math.round(bps)));
/** NEAR kept back on a buy for gas (300 TGas). */
const GAS_RESERVE = 50_000_000_000_000_000_000_000n;
const when = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function NearMarket({ cfg, token }: { cfg: NearConfig; token: string }) {
  if (!nearLive(cfg)) return <NearNotLive cfg={cfg} />;
  if (!isNearMarketAccount(cfg, token)) {
    return <div className="glass mx-auto max-w-xl p-5 text-sm text-warn">That is not an UniPad token on {cfg.label} (tokens are accounts under <span className="font-mono">{cfg.factory}</span>).</div>;
  }
  return <Market cfg={cfg} token={token} />;
}

function Market({ cfg, token }: { cfg: NearConfig; token: string }) {
  const w = useNearWallet(cfg);
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);
  const nearBal = useNearBalance(cfg, w.accountId, tick);
  const price = useNativeUsd("NEAR");
  const px = liveUsd(price); // 0 unless a LIVE price answered (never the fixed anchor)
  const busyRef = useRef(false);

  const [info, setInfo] = useState<{ value?: NearMarketInfo; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    readMarketInfo(cfg, token).then((value) => { if (live) setInfo({ value }); }, (e) => { if (live) setInfo((p) => ({ value: p?.value, error: explainNearError(e) })); });
    return () => { live = false; };
  }, [cfg, token]);

  const [state, setState] = useState<{ value?: NearMarketState; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      if (busyRef.current) return;
      readMarketState(cfg, token).then(
        (value) => { if (live) setState({ value }); },
        (e) => { if (live) setState((p) => ({ value: p?.value, error: explainNearError(e) })); },
      );
    };
    read();
    const t = setInterval(read, 10_000);
    return () => { live = false; clearInterval(t); };
  }, [cfg, token, tick]);

  // The connected account's token balance and registration.
  const [acct, setAcct] = useState<{ balance: bigint; registered: boolean } | null>(null);
  useEffect(() => {
    if (!w.accountId) { setAcct(null); return; }
    let live = true;
    Promise.all([readFtBalance(cfg, token, w.accountId), readStorageBalance(cfg, token, w.accountId)]).then(
      ([balance, sb]) => { if (live) setAcct({ balance, registered: sb !== null }); },
      () => { if (live) setAcct(null); },
    );
    return () => { live = false; };
  }, [cfg, token, w.accountId, tick]);

  // Trades: server (indexer + ring), else the indexer from this browser, else the ring.
  const [trades, setTrades] = useState<{ list: NearTrade[]; source: string; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const read = async () => {
      try {
        const r = await fetch(withBase(`/api/near/trades?chain=${cfg.key}&token=${encodeURIComponent(token)}`), { cache: "no-store" });
        const j = await r.json();
        if (!r.ok || !Array.isArray(j.trades)) throw new Error(j?.error ?? `HTTP ${r.status}`);
        const list = (j.trades as unknown[]).map(tradeFromJson).filter((t): t is NearTrade => !!t);
        if (live) setTrades({ list, source: j.source });
      } catch {
        const [hist, ring] = await Promise.allSettled([fetchTradeHistory(cfg, token), readRecentTrades(cfg, token)]);
        if (!live) return;
        if (hist.status === "rejected" && ring.status === "rejected") {
          setTrades((p) => ({ list: p?.list ?? [], source: p?.source ?? "none", error: explainNearError(ring.reason) }));
          return;
        }
        setTrades({ list: mergeTrades(hist.status === "fulfilled" ? hist.value.trades : [], ring.status === "fulfilled" ? tradesFromRing(token, ring.value) : []), source: hist.status === "fulfilled" ? "indexer" : "ring" });
      }
    };
    void read();
    // 4 s while the page is looked at (a new trade reaches the list and the chart within one poll;
    // the answer is a few KB from the server's own index), nothing while the tab is hidden, one read
    // the moment it shows again.
    const t = setInterval(() => { if (!document.hidden) void read(); }, 4_000);
    const onVis = () => { if (!document.hidden) void read(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { live = false; clearInterval(t); document.removeEventListener("visibilitychange", onVis); };
  }, [cfg, token, tick]);

  const [holders, setHolders] = useState<{ list: NearHolder[]; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const all: NearHolder[] = [];
        for (let off = 0; off < 1_000; off += 200) {
          const page = await readHolders(cfg, token, off, 200);
          all.push(...page);
          if (page.length < 200) break;
        }
        if (live) setHolders({ list: all.filter((h) => BigInt(h.balance) > 0n).sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : BigInt(b.balance) < BigInt(a.balance) ? -1 : 0)) });
      } catch (e) {
        if (live) setHolders((p) => ({ list: p?.list ?? [], error: explainNearError(e) }));
      }
    })();
    return () => { live = false; };
  }, [cfg, token, tick]);

  const m = info?.value;
  const s = state?.value;
  // Each trade at its exact time (a 200-wallet bundle lands in one block: those trades share one
  // second, not 200 fake ones), in USD when NEAR's price answered, else in NEAR.
  const rate = useChartRate(px, "near");
  const chartTrades = useMemo(() => (trades && m ? fromNearTrades(trades.list, rate > 0 ? rate : 1, rate) : []), [trades, m, rate]);
  const devs = useMemo(() => new Set(m?.creator ? [m.creator.toLowerCase()] : []), [m?.creator]);

  if (!info || (!m && !info.error)) return <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Reading the market from {cfg.label}…</div>;
  if (!m) {
    return (
      <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm" role="status">
        <p className="text-warn">{/UNKNOWN_ACCOUNT|does not exist/i.test(info.error ?? "") ? `No UniPad market at this account on ${cfg.label}.` : `Couldn't read the market (${info.error}).`}</p>
        <p className="break-all font-mono text-xs text-mut">{token}</p>
      </div>
    );
  }

  const meta = m.meta;
  const symbol = meta.symbol;
  const img = iconSrc(meta.icon);
  const vN = s ? BigInt(s.v_n) : BigInt(m.virtual_near);
  const vT = s ? BigInt(s.v_t) : BigInt(m.virtual_token ?? VIRTUAL_TOKEN);
  const supply = s ? BigInt(s.total_supply) : BigInt(m.total_supply_at_launch);
  const priceN = priceNear(vN, vT);
  const mcapN = mcapNear(vN, vT, supply);
  const raise = curveRaise(BigInt(m.virtual_near), m.platform_alloc_bps ?? 0);
  const progress = s?.progress_bps ?? 0;
  const phase = s?.phase ?? "Curve";
  const g = s?.grad ?? null;
  const r = m.rules;
  const now = Date.now();
  const premiumNow = r ? linearDecay(r.anti_snipe_bps, Math.max(0, now - r.start_ms), r.anti_snipe_duration_ms) : 0;
  const poolUrl = g?.pool_id != null ? `${cfg.refApp}/pool/${g.pool_id}` : null;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <Link href={`/near?chain=${cfg.key}`} className="text-xs text-mut hover:text-fg">← NEAR launches</Link>
      <header className="glass flex flex-wrap items-center gap-4 p-4">
        <TokenAvatar src={img} symbol={symbol} address={token} size={64} square />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{meta.name} <span className="text-base text-mut">${symbol}</span></h1>
          <p className="truncate font-mono text-xs text-mut">{token}</p>
          {meta.description && <p className="mt-1 line-clamp-2 whitespace-pre-line text-sm text-mut">{meta.description}</p>}
        </div>
        <span className="chip border-acc/40 bg-acc/10 text-acc"><ChainLogo bare chainKey={cfg.key} label={cfg.label} size={12} /> {cfg.label}</span>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="nm-stats">
            <h2 id="nm-stats" className="font-medium">Market</h2>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              <div><dt className="text-mut">Price</dt><dd className="num">{fmtPrice(priceN)} NEAR{px > 0 && <span className="block text-xs text-mut">${fmtPrice(priceN * px)}</span>}</dd></div>
              <div><dt className="text-mut">Market cap</dt><dd className="num">{px > 0 ? usd(mcapN * px) : <span title="USD price unavailable">{mcapN.toLocaleString("en-US", { maximumFractionDigits: 1 })} NEAR</span>}{px > 0 && <span className="block text-xs text-mut">{mcapN.toLocaleString("en-US", { maximumFractionDigits: 1 })} NEAR</span>}</dd></div>
              <div><dt className="text-mut">{phase === "Curve" ? "Real liquidity" : "Pool NEAR"}</dt><dd className="num">{(() => {
                const raw = phase === "Curve" ? BigInt(s?.real_n ?? "0") : g ? BigInt(g.pool_near) : null;
                if (raw === null) return "-";
                const n = `${formatNear(raw, 3)} NEAR`;
                return px > 0 ? <>{usd((Number(raw) / 1e24) * px)}<span className="block text-xs text-mut">{n}</span></> : n;
              })()}</dd></div>
              <div><dt className="text-mut">Fee on every trade</dt><dd className="num">{(() => { const f = nearFees(m); return `${pct(f.platformBps)} platform + ${pct(f.creatorBps)} creator`; })()}<span className="block text-xs text-mut">{nearFees(m).onAnyApp ? "on any app, on chain" : "curve only"}</span></dd></div>
              {(m.platform_alloc_bps ?? 0) > 0 && <div><dt className="text-mut">Platform allocation</dt><dd className="num">{pct(m.platform_alloc_bps!)} of supply<span className="block text-xs text-mut">{formatUnits(BigInt(m.platform_alloc ?? "0"), 6, 0)} tokens, {s && BigInt(s.platform_alloc_held ?? "0") === 0n && phase === "Graduated" ? "released at graduation" : "held until graduation"}</span></dd></div>}
              {typeof m.platform_share_bps === "number" && <div><dt className="text-mut">Platform keeps of creator fees</dt><dd className="num">{pct(m.platform_share_bps)}<span className="block text-xs text-mut">owner-adjustable, up to {pct(m.max_platform_share_bps ?? 5000)}</span></dd></div>}
              {atomicAppFeeBps(m) > 0 && <div><dt className="text-mut">App fee (this app)</dt><dd className="num">{pct(atomicAppFeeBps(m))}<span className="block text-xs text-mut">in the same transaction</span></dd></div>}
              <div><dt className="text-mut">Starting virtual NEAR</dt><dd className="num">{formatNear(BigInt(m.virtual_near), 2)} NEAR</dd></div>
              <div><dt className="text-mut">Supply</dt><dd className="num">{formatUnits(supply, 6, 0)}{s && BigInt(s.burned) > 0n && <span className="block text-xs text-mut">{formatUnits(BigInt(s.burned), 6, 0)} burned</span>}</dd></div>
              <div><dt className="text-mut">Holders</dt><dd className="num">{s?.holder_count ?? "-"}</dd></div>
              <div><dt className="text-mut">Volume</dt><dd className="num">{s ? `${formatNear(BigInt(s.volume_near), 2)} NEAR` : "-"}</dd></div>
              <div><dt className="text-mut">Trades</dt><dd className="num">{s?.trade_count ?? "-"}</dd></div>
            </dl>
            <p className="rounded border border-acc/20 bg-acc/5 p-2 text-[11px] text-mut" role="note">{feeDisclosure(nearFees(m))}{(m.platform_alloc_bps ?? 0) > 0 ? ` ${allocDisclosure(m.platform_alloc_bps!, phase === "Graduated")}` : ""}{typeof m.platform_share_bps === "number" ? ` ${shareDisclosure(m.platform_share_bps)}` : ""}{atomicAppFeeBps(m) > 0 ? ` Trading here adds this app's ${pct(atomicAppFeeBps(m))} app fee on top, inside the same transaction.` : ""}</p>
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-mut">
                <span>{phase === "Graduated" ? "Graduated into Ref Finance" : phase === "Graduating" ? "Sold out: moving liquidity into Ref Finance" : `Curve: ${formatNear(BigInt(s?.real_n ?? "0"), 3)} of ${formatNear(raise, 2)} NEAR raised`}</span>
                <span className="num">{(progress / 100).toFixed(1)}%</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-acc" style={{ width: `${Math.min(100, progress / 100)}%` }} /></div>
              <p className="text-[11px] text-mut">The buy that takes the last curve token graduates the market into a fresh Ref Finance pool. The market account has no keys and no withdraw path, so that liquidity is locked forever.</p>
            </div>
            {state?.error && <p className="text-[11px] text-mut">Couldn&apos;t refresh the market ({state.error}); showing the last read.</p>}
          </section>

          {phase !== "Curve" && <GradBox cfg={cfg} token={token} state={s!} w={w} busyRef={busyRef} onDone={bump} poolUrl={poolUrl} />}

          <section className="glass space-y-2 p-4" aria-labelledby="nm-chart">
            <h2 id="nm-chart" className="font-medium">Chart</h2>
            {!trades ? <p className="text-sm text-mut">Reading trades…</p> : chartTrades.length === 0 ? <p className="text-sm text-mut">No trades yet.</p> : (
              <PriceChart trades={chartTrades} dev={devs} usd={px > 0} quote={rate > 0 ? { symbol: "NEAR", usd: rate } : null} supply={Number(supply) / 1e6} />
            )}
            {trades?.source === "ring" && <p className="text-[11px] text-mut">The indexer did not answer; showing the last {trades.list.length} trades kept by the market itself.</p>}
          </section>

          {r && (
            <section className="glass space-y-1.5 p-4 text-sm" aria-labelledby="nm-rules">
              <h2 id="nm-rules" className="font-medium">Launch rules</h2>
              {r.anti_snipe_bps > 0 && <p className="text-mut">Anti-snipe premium: {pct(r.anti_snipe_bps)} at launch, falling to 0 by {when(r.start_ms + r.anti_snipe_duration_ms)}{premiumNow > 0 ? ` (about ${pct(premiumNow)} now)` : " (over)"}. Paid to the treasury; the creator is exempt.</p>}
              {r.allowlist_until_ms > 0 && <p className="text-mut">Allowlist: {r.allowlist_len} accounts may buy until {when(r.allowlist_until_ms)}{now >= r.allowlist_until_ms ? " (over: anyone can buy)" : ""}.</p>}
              {r.max_buy_until_ms > 0 && <p className="text-mut">Max buy: {pct(r.max_buy_bps)} of supply per account per block until {when(r.max_buy_until_ms)}{now >= r.max_buy_until_ms ? " (over)" : ""}.</p>}
              <p className="text-[11px] text-mut">Sells are never taxed or blocked.</p>
            </section>
          )}

          <section className="glass space-y-2 p-4" aria-labelledby="nm-trades">
            <h2 id="nm-trades" className="font-medium">Trades</h2>
            {!trades ? <p className="text-sm text-mut">Reading trades…</p> : trades.list.length === 0 ? <p className="text-sm text-mut">{trades.error ? `Couldn't read trades (${trades.error}).` : "No trades yet."}</p> : (
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left text-xs text-mut"><tr><th className="py-1">Side</th><th>NEAR</th><th>{symbol}</th><th>Trader</th><th>Time</th></tr></thead>
                  <tbody>
                    {[...trades.list].reverse().slice(0, 100).map((t) => (
                      <tr key={t.seq} className="border-t border-line">
                        <td className={clsx("py-1", t.isBuy ? "text-up" : "text-down")}>{t.isBuy ? "Buy" : "Sell"}</td>
                        <td>{formatNear(tradeNearGross(t), 4)}</td>
                        <td>{formatUnits(t.tokens, 6, 0)}</td>
                        <td>{devs.has(t.trader.toLowerCase()) && <span className={clsx("mr-1 rounded px-1 text-[10px] font-bold", t.isBuy ? "bg-warn/15 text-warn" : "bg-down/15 text-down")}>DEV</span>}{t.txHash ? <a className="font-mono text-xs text-acc hover:underline" href={nearExplorerUrl(cfg, "tx", t.txHash)} target="_blank" rel="noreferrer">{shortNear(t.trader)}</a> : <span className="font-mono text-xs">{shortNear(t.trader)}</span>}</td>
                        <td className="text-xs text-mut">{ago(t.tsMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="nm-trade">
            <h2 id="nm-trade" className="label">Trade · {cfg.label}</h2>
            {w.accountId ? <NearAccountBar cfg={cfg} w={w} balance={nearBal} /> : null}
            {phase === "Curve" ? (
              <TradeBox cfg={cfg} token={token} info={m} state={s ?? null} w={w} nearBal={nearBal} acct={acct} busyRef={busyRef} onDone={bump} />
            ) : phase === "Graduated" && poolUrl && g?.pool_id != null ? (
              <RefTradeBox cfg={cfg} token={token} info={m} pool={g.pool_id} poolUrl={poolUrl} w={w} nearBal={nearBal} acct={acct} busyRef={busyRef} onDone={bump} />
            ) : (
              <p className="text-sm text-mut">The curve is closed while the liquidity moves into Ref Finance. Trading opens there as soon as the pool is funded.</p>
            )}
            {w.accountId && acct && <p className="text-[11px] text-mut">You hold {formatUnits(acct.balance, 6, 2)} {symbol}.</p>}
          </section>

          {phase === "Curve" && w.accountId && <BulkBuyBox cfg={cfg} token={token} info={m} state={s ?? null} w={w} nearBal={nearBal} acct={acct} busyRef={busyRef} onDone={bump} />}

          <FeesBox cfg={cfg} token={token} info={m} state={s ?? null} w={w} busyRef={busyRef} onDone={bump} />

          <NearRewards cfg={cfg} token={token} symbol={symbol} w={w} busyRef={busyRef} onDone={bump} tick={tick} />

          <section className="glass space-y-2 p-4" aria-labelledby="nm-holders">
            <h2 id="nm-holders" className="font-medium">Holders</h2>
            {!holders ? <p className="text-sm text-mut">Reading holders…</p> : holders.list.length === 0 ? <p className="text-sm text-mut">{holders.error ? `Couldn't read holders (${holders.error}).` : "No holders yet."}</p> : (
              <ol className="space-y-1 text-xs">
                {holders.list.slice(0, 20).map((h, i) => (
                  <li key={h.account_id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate"><span className="text-mut">{i + 1}.</span> <a className="font-mono text-acc hover:underline" href={nearExplorerUrl(cfg, "address", h.account_id)} target="_blank" rel="noreferrer">{shortNear(h.account_id)}</a>
                      {h.account_id === m.creator && <span className="ml-1 text-mut">(creator)</span>}{h.account_id === m.ref_exchange && <span className="ml-1 text-mut">(Ref pool)</span>}</span>
                    <span className="num shrink-0">{((Number(BigInt(h.balance)) / Number(supply)) * 100).toFixed(2)}%</span>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section className="glass space-y-1 p-4 text-xs text-mut">
            <p>Creator <a className="font-mono text-acc hover:underline" href={nearExplorerUrl(cfg, "address", m.creator)} target="_blank" rel="noreferrer">{shortNear(m.creator)}</a> · launch #{m.index}</p>
            <p><a className="text-acc hover:underline" href={nearExplorerUrl(cfg, "address", token)} target="_blank" rel="noreferrer">Token and market on explorer ↗</a></p>
          </section>
        </div>
      </div>
    </div>
  );
}

function TradeBox({ cfg, token, info, state, w, nearBal, acct, busyRef, onDone }: {
  cfg: NearConfig; token: string; info: NearMarketInfo; state: NearMarketState | null; w: NearWalletState; nearBal: bigint | null;
  acct: { balance: bigint; registered: boolean } | null; busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const symbol = info.meta.symbol;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ hash: string; text: string } | null>(null);
  const [qtick, setQtick] = useState(0);
  const decimals = side === "buy" ? 24 : 6;
  const raw = parseUnits(amt, decimals);
  const who = w.accountId;
  // The app fee rides IN the trade on markets since 2026-10-17 (0 on older ones: curve exempt).
  const appBps = atomicAppFeeBps(info);
  const key = `${side}:${raw ?? ""}:${who ?? ""}:${qtick}:${state?.v_n ?? ""}:${appBps}`;
  const [quote, setQuote] = useState<{ key: string; buy?: NearBuyQuote; sell?: NearSellQuote; terms?: NearBuyTerms; error?: string } | null>(null);
  useEffect(() => { setDone(null); setError(""); }, [who]);

  // The market's own quote (300 ms debounce), for the connected account (registration and
  // premium included); without a wallet, for an account that is neither creator nor registered.
  useEffect(() => {
    if (raw === null || raw === 0n) { setQuote(null); return; }
    let live = true;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const q = side === "buy"
            ? { buy: await readQuoteBuy(cfg, token, raw, who, appBps), terms: who ? await readBuyTerms(cfg, token, who) : undefined }
            : { sell: await readQuoteSell(cfg, token, raw, appBps) };
          if (live) setQuote({ key, ...q });
        } catch (e) {
          if (live) setQuote({ key, error: explainNearError(e) });
        }
      })();
    }, 300);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const cur = quote && quote.key === key ? quote : null;
  const out = side === "buy" ? (cur?.buy ? BigInt(cur.buy.tokens_out) : undefined) : (cur?.sell ? BigInt(cur.sell.near_out) : undefined);
  const minOut = out !== undefined ? withSlippage(out, slip) : undefined;
  const held = side === "buy" ? nearBal : acct?.balance ?? null;
  const room = held === null ? null : side === "buy" ? (held > GAS_RESERVE ? held - GAS_RESERVE : 0n) : held;
  const short = room !== null && raw !== null && raw > room;
  const terms = cur?.terms;
  const blocked = side === "buy" && terms ? (!terms.allowed ? "This market is allowlist-only for now, and this account is not on the list." : terms.max_tokens_per_block !== null && out !== undefined && out > BigInt(terms.max_tokens_per_block) ? `Max buy right now is ${formatUnits(BigInt(terms.max_tokens_per_block), 6, 0)} ${symbol} per block. Buy less.` : "") : "";
  const tooSmall = out !== undefined && out === 0n;

  const setPortion = (p: number) => {
    if (room === null) return;
    // Max sells the exact balance (BigInt), never a float.
    setAmt(p === 100 ? toPlain(room, decimals) : toPlain((room * BigInt(p)) / 100n, decimals));
  };

  async function submit() {
    if (busyRef.current || raw === null || !who || !cur || cur.error || minOut === undefined || minOut <= 0n || blocked) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setDone(null);
    try {
      let tx;
      let appPaid = 0n;
      if (side === "buy") {
        // A fresh quote at click time: the minimum comes from it, never from a stale screen.
        const [q, t] = await Promise.all([readQuoteBuy(cfg, token, raw, who, appBps), readBuyTerms(cfg, token, who)]);
        if (!t.allowed) throw new Error("This market is allowlist-only for now, and this account is not on the list.");
        if (BigInt(q.tokens_out) === 0n) throw new Error("That amount buys nothing (too small, or the curve is closed).");
        if (t.max_tokens_per_block !== null && BigInt(q.tokens_out) > BigInt(t.max_tokens_per_block)) throw new Error("That buy is over this launch's max buy per block right now. Buy less.");
        appPaid = BigInt(q.app_fee ?? "0");
        tx = buyTx(token, withSlippage(BigInt(q.tokens_out), slip), raw, appBps);
      } else {
        const q = await readQuoteSell(cfg, token, raw, appBps);
        if (BigInt(q.near_out) === 0n) throw new Error("That sell returns nothing (too small, or more than the curve holds).");
        appPaid = BigInt(q.app_fee ?? "0");
        // near_out is already net of the app fee: the minimum is on what the seller gets.
        tx = sellTx(token, raw, withSlippage(BigInt(q.near_out), slip), appBps);
      }
      const res = await w.send(tx);
      const hash = outcomeHash(res);
      const ev = tradesFromLogs(outcomeLogs(res, token), token, hash).find((t) => t.trader === who);
      if (!ev) {
        setDone({ hash, text: "Confirmed. Refresh in a moment to see the trade." });
      } else if (ev.isBuy) {
        const refund = raw - (side === "buy" && !acct?.registered ? HOLDER_STORAGE_DEPOSIT : 0n) - tradeNearGross(ev) - appPaid;
        const appText = appPaid > 0n ? `, app fee ${formatNear(appPaid, 6)}` : "";
        setDone({ hash, text: `Bought ${formatUnits(ev.tokens, 6, 2)} ${symbol} for ${formatNear(tradeNearGross(ev), 6)} NEAR (fee ${formatNear(ev.fee, 6)}${appText}${ev.premium > 0n ? `, anti-snipe premium ${formatNear(ev.premium, 6)}` : ""})${ev.soldOut && refund > 0n ? `; about ${formatNear(refund, 6)} NEAR was refunded` : ""}${ev.soldOut ? ". The curve sold out: the market is graduating into Ref Finance." : "."}` });
      } else {
        setDone({ hash, text: `Sold ${formatUnits(ev.tokens, 6, 2)} ${symbol} for ${formatNear(tradeNearGross(ev), 6)} NEAR (fee ${formatNear(ev.fee, 6)}${appPaid > 0n ? `, app fee ${formatNear(appPaid, 6)}` : ""}).` });
      }
      setAmt("");
    } catch (e) {
      setError(explainNearError(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
      setQtick((t) => t + 1);
      onDone();
    }
  }

  if (!w.accountId) return <NearConnectList w={w} cfg={cfg} title="Connect a NEAR wallet to trade" onError={setError} />;
  const unit = side === "buy" ? "NEAR" : symbol;
  const b = cur?.buy;
  const sq = cur?.sell;
  // The one fee line: the market's on-chain platform + creator fee, this app's fee inside the
  // trade, and the anti-snipe premium while it lasts (all from the quote this panel uses).
  const onChain = nearFees(info);
  const feeParts: FeePart[] | null = out === undefined ? null : [
    { label: "Creator fee", bps: onChain.creatorBps },
    { label: "Platform fee", bps: onChain.platformBps },
    ...(appBps > 0 ? [{ label: "App fee", bps: appBps, amount: `${formatNear(BigInt((side === "buy" ? b?.app_fee : sq?.app_fee) ?? "0"), 6)} NEAR` }] : []),
    ...(b && BigInt(b.premium) > 0n ? [{ label: "Anti-snipe premium", bps: terms ? terms.premium_bps : null, amount: `${formatNear(BigInt(b.premium), 6)} NEAR` }] : []),
  ];
  const feeExtras: FeeExtra[] = b && BigInt(b.storage_fee) > 0n ? [{ label: "Registration (once)", text: `${formatNear(BigInt(b.storage_fee), 4)} NEAR` }] : [];
  const details = [
    ...(out !== undefined && (b || sq) ? [{ label: "Platform + creator fee", value: `${formatNear(BigInt(side === "buy" ? b!.fee : sq!.fee), 6)} NEAR` }] : []),
    ...(terms?.max_tokens_per_block ? [{ label: "Max buy per block now", value: `${formatUnits(BigInt(terms.max_tokens_per_block), 6, 0)} ${symbol}` }] : []),
  ];
  const inputError = raw === null && amt !== "" ? `Enter a ${unit} amount like 1 or 0.5 (at most ${decimals} decimals).` : raw === 0n ? "Enter an amount above zero." : null;
  return (
    <div className="space-y-2.5">
      <div className="flex rounded-xl border border-white/[0.06] bg-black/20 p-1">
        {(["buy", "sell"] as const).map((x) => (
          <button key={x} type="button" disabled={busy} onClick={() => { setSide(x); setAmt(""); setDone(null); }} aria-pressed={side === x}
            className={clsx("flex-1 rounded-lg py-1.5 text-sm font-bold capitalize transition disabled:opacity-60", side === x ? (x === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut hover:text-fg")}>{x}</button>
        ))}
      </div>
      <label className="block">
        <span className="flex items-center justify-between">
          <span className="label">{side === "buy" ? "You pay (NEAR)" : `You sell (${symbol})`}</span>
          <span className="text-[11px] text-mut">{held === null ? "balance -" : `${formatUnits(held, decimals, 4)} ${unit}`}</span>
        </span>
        <input className="input mt-1" inputMode="decimal" autoComplete="off" maxLength={48} disabled={busy} value={amt} onChange={(e) => setAmt(e.target.value.trim())} placeholder="0.0" aria-invalid={amt !== "" && raw === null} />
      </label>
      <div className="grid grid-cols-4 gap-1">
        {[25, 50, 75, 100].map((p) => (
          <button key={p} type="button" onClick={() => setPortion(p)} disabled={room === null || busy} className="rounded-md border border-white/10 py-1 text-[11px] text-mut transition hover:text-fg disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
        ))}
      </div>
      <TradeSummary
        receive={out === undefined ? null : side === "buy" ? `${formatUnits(out, 6, 4)} ${symbol}` : `${formatNear(out, 6)} NEAR`}
        loading={raw !== null && raw > 0n && !cur}
        fees={feeParts}
        extras={feeExtras}
        minReceived={minOut === undefined ? null : side === "buy" ? `${formatUnits(minOut, 6, 4)} ${symbol}` : `${formatNear(minOut, 6)} NEAR`}
        details={details}
        slippage={{ bps: slip, onChange: busy ? undefined : (x) => setSlip(clampSlip(x)), presets: SLIPPAGE }}
        error={cur?.error ?? inputError}
      >
        {b?.graduates && <p className="text-[11px] text-acc">This buy sells out the curve: {formatNear(BigInt(b.refund), 6)} NEAR is refunded and the market graduates into Ref Finance in the same transaction.</p>}
        {blocked && <p className="text-[11px] text-warn">{blocked}</p>}
        {tooSmall && <p className="text-[11px] text-warn">That amount is too small to trade{side === "sell" ? " (or more than the curve holds)" : ""}.</p>}
      </TradeSummary>
      {short && <p className="text-[11px] text-warn">{side === "buy" ? "Not enough NEAR for that amount plus gas." : `You hold less ${symbol} than that.`}</p>}
      <button type="button" onClick={submit} disabled={busy || raw === null || !cur || !!cur.error || minOut === undefined || minOut <= 0n || short || !!blocked || w.wrongNetwork}
        className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")}>
        {busy && <NearSpinner />}
        {busy ? "Confirm in your wallet…" : side === "buy" ? `Buy ${symbol}` : `Sell ${symbol}`}
      </button>
      {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
      {done && (
        <p className="rounded border border-up/30 bg-up/5 p-2 text-[11px] text-up" role="status">
          {done.text} {done.hash && <a className="underline" href={nearExplorerUrl(cfg, "tx", done.hash)} target="_blank" rel="noreferrer">View ↗</a>}
        </p>
      )}
    </div>
  );
}

/** After graduation: trade on the market's Ref Finance v1 pool from here (Ref instant swaps). Ref is
 *  not the pad's curve, so the app's 0.3% swap fee applies on top (lib/near/appFee.ts): a buy wraps
 *  and swaps the amount less the fee and sends the fee as NEAR to the market's treasury; a sell pays
 *  it out of the wNEAR received; both only after the trade is confirmed (a second signature).
 *  A market since 2026-10-16 charges its platform + creator fee itself as a
 *  token levy on the way into or out of Ref: a sell swaps `amount - levy` (the minimum is Ref's
 *  quote for that net amount), a buy delivers Ref's output minus the levy (Ref checks its minimum
 *  before the levy). Quotes come from Ref's own `get_return`.
 *  A market since 2026-10-17 takes the app fee on a SELL atomically: the token's ft_transfer_call
 *  carries `app_fee_bps` and keeps the fee (in tokens, for the treasury) in the same call, so a
 *  sell is one transaction and a failed swap costs nothing. A BUY cannot be made atomic (wrap.near
 *  and Ref are third-party contracts), so its NEAR fee stays a second transaction. */
function RefTradeBox({ cfg, token, info, pool, poolUrl, w, nearBal, acct, busyRef, onDone }: {
  cfg: NearConfig; token: string; info: NearMarketInfo; pool: number; poolUrl: string; w: NearWalletState; nearBal: bigint | null;
  acct: { balance: bigint; registered: boolean } | null; busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const symbol = info.meta.symbol;
  const fees = nearFees(info);
  const levyBps = fees.onAnyApp ? fees.totalBps : 0;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ hash: string; text: string } | null>(null);
  const [qtick, setQtick] = useState(0);
  const decimals = side === "buy" ? 24 : 6;
  const raw = parseUnits(amt, decimals);
  const who = w.accountId;
  // The app fee goes to the market's own treasury (re-read live before anything is sent).
  const feeTo = nearFeeRecipient(info.treasury);
  // Sells on markets since 2026-10-17: the app fee rides IN the token's ft_transfer_call.
  const sellAppBps = atomicAppFeeBps(info);
  const buySplit = side === "buy" && raw !== null && raw > 0n ? refBuySplit(raw, feeTo) : null;
  const key = `${side}:${raw ?? ""}:${qtick}:${sellAppBps}`;
  const [quote, setQuote] = useState<{ key: string; refOut?: bigint; error?: string } | null>(null);
  useEffect(() => {
    if (raw === null || raw === 0n) { setQuote(null); return; }
    let live = true;
    const t = setTimeout(() => {
      const q = side === "buy"
        ? readRefReturn(cfg, info.ref_exchange, pool, info.wnear, buySplit ? buySplit.net : raw, token)
        : readRefReturn(cfg, info.ref_exchange, pool, token, refSellMin(raw, levyBps, 0n, slip, sellAppBps).net, info.wnear);
      q.then((refOut) => { if (live) setQuote({ key, refOut }); }, (e) => { if (live) setQuote({ key, error: explainNearError(e) }); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const cur = quote && quote.key === key ? quote : null;
  const sellSplit = raw !== null && raw > 0n && side === "sell" ? refSellMin(raw, levyBps, 0n, slip, sellAppBps) : null;
  const levy = sellSplit ? sellSplit.levy : cur?.refOut !== undefined && side === "buy" ? levyOn(cur.refOut, levyBps) : 0n;
  // A sell's app fee: atomic (tokens, inside the sell) on markets since 2026-10-17; otherwise it
  // comes off the wNEAR the sell returns, in a second transaction.
  const sellFee = side === "sell" && cur?.refOut !== undefined && sellAppBps === 0 ? refSellFee(cur.refOut, feeTo) : null;
  const appFeeShown = side === "buy" ? buySplit?.fee ?? 0n : sellFee?.fee ?? 0n;
  const receive = cur?.refOut === undefined ? undefined : side === "buy" ? cur.refOut - levy : sellFee ? sellFee.receive : cur.refOut;
  const held = side === "buy" ? nearBal : acct?.balance ?? null;
  const room = held === null ? null : side === "buy" ? (held > GAS_RESERVE ? held - GAS_RESERVE : 0n) : held;
  const short = room !== null && raw !== null && raw > room;

  async function submit() {
    if (busyRef.current || raw === null || raw === 0n || !who || !cur || cur.refOut === undefined || cur.refOut === 0n) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setDone(null);
    try {
      // The app fee's recipient, read live (unreadable = no fee, never a guessed account).
      let liveFeeTo: string | null = null;
      try { liveFeeTo = nearFeeRecipient((await readMarketInfo(cfg, token)).treasury); } catch { liveFeeTo = null; }
      let txs;
      let buyFee = 0n;
      let sellMin = 0n;
      if (side === "buy") {
        // The fee comes off the input: Ref swaps `net`, and the minimum is built from Ref's quote of `net`.
        const split = refBuySplit(raw, liveFeeTo);
        buyFee = split.fee;
        const out = await readRefReturn(cfg, info.ref_exchange, pool, info.wnear, split.net, token);
        if (out === 0n) throw new Error("That amount buys nothing on Ref.");
        const sb = await readStorageBalance(cfg, token, who);
        txs = refBuyTxs(token, info.wnear, info.ref_exchange, pool, split.net, refBuyMin(out, levyBps, slip).minOut, who, sb !== null);
      } else {
        const m0 = refSellMin(raw, levyBps, 0n, slip, sellAppBps);
        const out = await readRefReturn(cfg, info.ref_exchange, pool, token, m0.net, info.wnear);
        if (out === 0n) throw new Error("That sell returns nothing on Ref.");
        const wsb = await readStorageBalance(cfg, info.wnear, who);
        sellMin = refSellMin(raw, levyBps, out, slip, sellAppBps).minOut;
        txs = refSellTx(token, info.wnear, info.ref_exchange, pool, raw, sellMin, who, wsb !== null, sellAppBps);
      }
      let hash = "";
      let last = null as Awaited<ReturnType<typeof w.send>> | null;
      for (const tx of txs) { last = await w.send(tx); hash = outcomeHash(last); }
      // The trade is confirmed (w.send throws on any failed receipt): only now does the fee go out.
      let feeText = side === "sell" && sellAppBps > 0 ? ` App fee ${formatUnits(sellSplit?.appFee ?? 0n, 6, 4)} ${symbol} taken inside the sell.` : "";
      if (liveFeeTo && !(side === "sell" && sellAppBps > 0)) {
        const fee = side === "buy" ? buyFee : refSellFee((last ? wnearProceeds(outcomeLogs(last, info.wnear), info.ref_exchange, who) : null) ?? sellMin, liveFeeTo).fee;
        if (fee > 0n) {
          try {
            const feeTx = side === "buy"
              ? nearFeeTransferTx(liveFeeTo, fee)
              : wnearFeeTx(info.wnear, liveFeeTo, fee, (await readStorageBalance(cfg, info.wnear, liveFeeTo)) !== null);
            await w.send(feeTx);
            feeText = ` App fee ${formatNear(fee, 6)} ${side === "buy" ? "NEAR" : "wNEAR"} paid.`;
          } catch (e) {
            setError(`The trade went through, but the ${APP_SWAP_FEE_LABEL} app fee (${formatNear(fee, 6)} ${side === "buy" ? "NEAR" : "wNEAR"}) was not sent: ${explainNearError(e)}`);
          }
        }
      }
      setDone({ hash, text: `${side === "buy" ? `Bought on Ref Finance pool #${pool}.` : `Sold on Ref Finance pool #${pool}; the NEAR arrives as wNEAR.`}${feeText}` });
      setAmt("");
    } catch (e) {
      setError(explainNearError(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
      setQtick((t) => t + 1);
      onDone();
    }
  }

  if (!w.accountId) return <NearConnectList w={w} cfg={cfg} title="Connect a NEAR wallet to trade on Ref Finance" onError={setError} />;
  const unit = side === "buy" ? "NEAR" : symbol;
  const minRecv = cur?.refOut === undefined ? undefined : side === "buy" ? refBuyMin(cur.refOut, levyBps, slip).minReceived : sellAppBps > 0 ? withSlippage(cur.refOut, slip) : refSellFee(withSlippage(cur.refOut, slip), feeTo).receive;
  // The one fee line: the token's on-chain platform + creator levy, Ref's pool fee and this app's
  // fee (inside the sell on atomic markets, else the rate the trade charges when the treasury reads).
  const atomicSell = side === "sell" && sellAppBps > 0;
  const refParts: FeePart[] | null = receive === undefined ? null : [
    ...(levyBps > 0 ? [{ label: "Creator fee", bps: fees.creatorBps }, { label: "Platform fee", bps: fees.platformBps }] : []),
    { label: "Pool fee", bps: info.ref_pool_fee_bps },
    ...(atomicSell ? [{ label: "App fee", bps: sellAppBps, amount: `${formatUnits(sellSplit?.appFee ?? 0n, 6, 4)} ${symbol}` }]
      : feeTo ? [{ label: "App fee", bps: APP_SWAP_FEE_BPS, amount: `${formatNear(appFeeShown, 6)} ${side === "buy" ? "NEAR" : "wNEAR"}` }] : []),
  ];
  const refDetails = [
    ...(levyBps > 0 && receive !== undefined ? [{ label: "Token fee", value: `${formatUnits(levy, 6, 4)} ${symbol}` }] : []),
    ...(feeTo && buySplit && receive !== undefined ? [{ label: "Swapped on Ref", value: `${formatNear(buySplit.net, 6)} NEAR` }] : []),
  ];
  return (
    <div className="space-y-2.5">
      <div className="flex rounded-xl border border-white/[0.06] bg-black/20 p-1">
        {(["buy", "sell"] as const).map((x) => (
          <button key={x} type="button" disabled={busy} onClick={() => { setSide(x); setAmt(""); setDone(null); }} aria-pressed={side === x}
            className={clsx("flex-1 rounded-lg py-1.5 text-sm font-bold capitalize transition disabled:opacity-60", side === x ? (x === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut hover:text-fg")}>{x}</button>
        ))}
      </div>
      <label className="block">
        <span className="flex items-center justify-between">
          <span className="label">{side === "buy" ? "You pay (NEAR)" : `You sell (${symbol})`}</span>
          <span className="text-[11px] text-mut">{held === null ? "balance -" : `${formatUnits(held, decimals, 4)} ${unit}`}</span>
        </span>
        <input className="input mt-1" inputMode="decimal" autoComplete="off" maxLength={48} disabled={busy} value={amt} onChange={(e) => setAmt(e.target.value.trim())} placeholder="0.0" aria-invalid={amt !== "" && raw === null} />
      </label>
      <div className="grid grid-cols-4 gap-1">
        {[25, 50, 75, 100].map((p) => (
          <button key={p} type="button" onClick={() => { if (room !== null) setAmt(p === 100 ? toPlain(room, decimals) : toPlain((room * BigInt(p)) / 100n, decimals)); }} disabled={room === null || busy} className="rounded-md border border-white/10 py-1 text-[11px] text-mut transition hover:text-fg disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
        ))}
      </div>
      <TradeSummary
        receive={receive === undefined ? null : side === "buy" ? `${formatUnits(receive, 6, 4)} ${symbol}` : `${formatNear(receive, 6)} wNEAR`}
        loading={raw !== null && raw > 0n && !cur}
        fees={refParts}
        minReceived={minRecv === undefined ? null : side === "buy" ? `${formatUnits(minRecv, 6, 4)} ${symbol}` : `${formatNear(minRecv, 6)} wNEAR`}
        details={refDetails}
        slippage={{ bps: slip, onChange: busy ? undefined : (x) => setSlip(clampSlip(x)), presets: SLIPPAGE }}
        via={`Ref pool #${pool}`}
        error={cur?.error ?? (raw === null && amt !== "" ? `Enter a ${unit} amount like 1 or 0.5.` : raw === 0n ? "Enter an amount above zero." : null)}
      />
      {short && <p className="text-[11px] text-warn">{side === "buy" ? "Not enough NEAR for that amount plus gas." : `You hold less ${symbol} than that.`}</p>}
      <button type="button" onClick={submit} disabled={busy || raw === null || raw === 0n || !cur || !!cur.error || !cur.refOut || short || w.wrongNetwork}
        className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")}>
        {busy && <NearSpinner />}
        {busy ? "Confirm in your wallet…" : side === "buy" ? `Buy ${symbol} on Ref` : `Sell ${symbol} on Ref`}
      </button>
      {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
      {done && (
        <p className="rounded border border-up/30 bg-up/5 p-2 text-[11px] text-up" role="status">
          {done.text} {done.hash && <a className="underline" href={nearExplorerUrl(cfg, "tx", done.hash)} target="_blank" rel="noreferrer">View ↗</a>}
        </p>
      )}
    </div>
  );
}

/** Post-launch bulk buy into up to 200 wallets: per chunk of 40, ONE buy by the connected account
 *  (re-quoted right before signing, slippage minimum on chain) and an exact transfer to each wallet,
 *  in one atomic transaction (lib/near/bundle.ts). A bundle pays the app's 0.3% fee on top of the
 *  on-chain fees: one NEAR transfer to the market's treasury for the chunks that went through,
 *  sent after them (lib/near/appFee.ts). */
function BulkBuyBox({ cfg, token, info, state, w, nearBal, acct, busyRef, onDone }: {
  // Markets since 2026-10-17 take the app fee inside each chunk's buy (atomicAppFeeBps > 0).
  cfg: NearConfig; token: string; info: NearMarketInfo; state: NearMarketState | null; w: NearWalletState; nearBal: bigint | null;
  acct: { balance: bigint; registered: boolean } | null; busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const symbol = info.meta.symbol;
  const who = w.accountId;
  const [open, setOpen] = useState(false);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [slip, setSlip] = useState(100);
  const [terms, setTerms] = useState<NearBuyTerms | null>(null);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!who || !open) return;
    let live = true;
    readBuyTerms(cfg, token, who).then((t) => { if (live) setTerms(t); }, (e) => { if (live) setError(explainNearError(e)); });
    return () => { live = false; };
  }, [cfg, token, who, open, state?.v_n]);

  const n = wallets.length;
  const chunks = n ? planBundle(n, NEAR_BUNDLE_CAPACITY).chunks.length : 0;
  const spend = wallets.reduce((a, x) => a + x.amount, 0n);
  const feeTo = nearFeeRecipient(info.treasury);
  const appBps = atomicAppFeeBps(info);
  // Atomic: each chunk's buy pays appBps of its NEAR (rounded up per chunk; shown as the total).
  const appFee = appBps > 0 ? appFeeOf(spend, appBps) : feeTo ? appFeeOf(spend) : 0n;
  // Upper bound: every wallet new (registered ones skip the 0.0025 NEAR registration).
  const extra = BigInt(n) * HOLDER_STORAGE_DEPOSIT + BigInt(chunks) * NEAR_CHUNK_FEE + (chunks ? NEAR_CHUNK_GAS_HOLD : 0n);
  const proj = useMemo(
    () => (state && terms && n ? projectBulk(reservesOf(state), info.fee_bps, terms.premium_bps, !!acct?.registered, wallets.map((x) => x.amount), slip, undefined, appBps) : null),
    [state, terms, n, info.fee_bps, acct?.registered, wallets, slip, appBps],
  );
  const cap = terms?.max_tokens_per_block ? BigInt(terms.max_tokens_per_block) : null;
  const problem = !n ? null
    : !terms ? "Reading this market's launch rules…"
    : !terms.allowed ? "This market is allowlist-only for now, and your account is not on the list."
    : recipientsProblem(wallets.map((x) => x.address), { payer: who, token, refExchange: info.ref_exchange })
      ?? (proj?.graduates ? "This bundle would sell out the curve. Buy less (or buy the rest of the curve with a single buy)." : null)
      ?? (proj ? proj.chunkTokens.map((t) => maxBuyProblem([t], cap, false)).find(Boolean) ?? null : null)
      ?? (proj && proj.perWallet.some((t) => t === 0n) ? "A wallet's share rounds to 0 tokens: raise its amount." : null)
      ?? (wallets.some((x) => x.secret) && !keysSaved ? "Download and save the burner keys first (tick the box under the wallet list)." : null)
      ?? (nearBal !== null && nearBal < spend + (appBps > 0 ? 0n : appFee) + extra ? `Not enough NEAR: this needs up to ${formatNear(spend + (appBps > 0 ? 0n : appFee) + extra, 3)} NEAR (buys${appBps > 0 ? " incl. the app fee" : `, the ${APP_SWAP_FEE_LABEL} app fee`}, 0.0025 per new wallet, gas).` : null);
  // The one fee line: the on-chain platform + creator fee inside each buy, this app's fee (inside
  // each buy on atomic markets, else the rate of the one transfer after), the premium while it lasts.
  const onChain = nearFees(info);
  const bulkParts: FeePart[] | null = n ? [
    { label: "Creator fee", bps: onChain.creatorBps },
    { label: "Platform fee", bps: onChain.platformBps },
    ...(appBps > 0 ? [{ label: "App fee", bps: appBps, amount: `${formatNear(appFee, 6)} NEAR` }]
      : feeTo ? [{ label: "App fee", bps: APP_SWAP_FEE_BPS, amount: `${formatNear(appFee, 6)} NEAR` }] : []),
    ...(terms && terms.premium_bps > 0 ? [{ label: "Anti-snipe premium", bps: terms.premium_bps }] : []),
  ] : null;
  const projection: BundleProjection | null = n ? {
    pct: proj ? supplyShares(proj.perWallet, TOTAL_SUPPLY).pct : wallets.map(() => null),
    totalPct: proj ? supplyShares(proj.perWallet, TOTAL_SUPPLY).totalPct : null,
    note: `${chunks} transaction${chunks === 1 ? "" : "s"}.${cap !== null ? ` Max buy: ${formatUnits(cap, 6, 0)} ${symbol} per block counts each chunk's whole buy.` : ""}`,
    error: problem,
  } : null;

  async function run() {
    if (!who || busyRef.current || problem || !n) return;
    busyRef.current = true;
    setRunning(true);
    setError("");
    const list = wallets;
    // NEAR the confirmed chunks spent on their buys: the base of the app fee sent at the end.
    const spent: bigint[] = [];
    try {
      await runBundleChunks(
        initialProgress(planBundle(list.length, NEAR_BUNDLE_CAPACITY)),
        async (chunk, setStatus) => {
          const r = await execBulkChunk(cfg, token, who, chunk.wallets.map((i) => list[i].address), chunk.wallets.map((i) => list[i].amount), slip, w.send, () => setStatus("signing"), appBps);
          spent.push(r.deposit);
          return r;
        },
        setProgress,
      );
    } catch (e) {
      setError(explainNearError(e));
    }
    // The app fee for what went through (also after a failed chunk: the filled ones are bought).
    // Atomic markets already paid it inside each chunk's buy: nothing more is sent.
    try {
      if (appBps > 0) return;
      let liveFeeTo: string | null = null;
      try { liveFeeTo = nearFeeRecipient((await readMarketInfo(cfg, token)).treasury); } catch { liveFeeTo = null; }
      const fee = liveFeeTo ? bulkAppFee(spent) : 0n;
      if (liveFeeTo && fee > 0n) await w.send(nearFeeTransferTx(liveFeeTo, fee));
    } catch (e) {
      setError((prev) => `${prev ? `${prev} ` : ""}The ${APP_SWAP_FEE_LABEL} app fee for the filled wallets was not sent: ${explainNearError(e)}`);
    } finally {
      busyRef.current = false;
      setRunning(false);
      onDone();
    }
  }

  const filled = progress ? walletStatuses(n, progress).filter((x) => x === "filled").length : 0;
  return (
    <section className="glass space-y-3 p-4" aria-labelledby="nm-bulk">
      <div className="flex items-center justify-between">
        <h2 id="nm-bulk" className="font-medium">Bulk buy <span className="text-xs text-mut">into up to 200 wallets</span></h2>
        <button type="button" className="chip text-acc" onClick={() => setOpen((o) => !o)} aria-expanded={open}>{open ? "Hide" : "Open"}</button>
      </div>
      {open && (
        <>
          <BundleWallets
            chainLabel={cfg.label} native="NEAR" decimals={24} isAddress={isAccountId}
            addressHint="1f2e…64 hex (implicit) or name.testnet" caseSensitive generate={newNearBurner} secretLabel="secret key"
            capacity={NEAR_BUNDLE_CAPACITY} onChange={setWallets} projection={projection} progress={progress}
            keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={running} fileStem={`near-${symbol}`}
          />
          {n > 0 ? (
            <TradeSummary
              receive={proj ? `${formatUnits(proj.perWallet.reduce((a, t) => a + t, 0n), 6, 4)} ${symbol}` : null}
              loading={!proj && !problem}
              fees={bulkParts}
              details={[
                { label: "Buys", value: `${formatNear(spend, 4)} NEAR` },
                { label: "Total cost", value: `${formatNear(appBps > 0 ? spend : spend + appFee, 4)} NEAR` },
                { label: "Registrations + gas, up to", value: `${formatNear(extra, 3)} NEAR` },
              ]}
              slippage={{ bps: slip, onChange: running ? undefined : (x) => setSlip(clampSlip(x)), presets: SLIPPAGE }}
            />
          ) : null}
          <button type="button" className="btn-primary flex w-full items-center justify-center gap-2" disabled={running || !n || !!problem || w.wrongNetwork} onClick={run}>
            {running && <NearSpinner />}{running ? "Confirm each transaction in your wallet…" : `Buy into ${n || ""} wallet${n === 1 ? "" : "s"}`}
          </button>
          {progress && !running && <p className="text-[11px] text-mut" role="status">{filled} of {n} wallets filled.{filled < n ? " Nothing after the failed transaction was sent." : ""}</p>}
          {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}

function GradBox({ cfg, token, state, w, busyRef, onDone, poolUrl }: {
  cfg: NearConfig; token: string; state: NearMarketState; w: NearWalletState; busyRef: React.MutableRefObject<boolean>; onDone: () => void; poolUrl: string | null;
}) {
  const g = state.grad;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMsg(null);
    try {
      await w.send(continueGraduationTx(token));
      setMsg({ ok: true, text: "Sent: the next graduation step is running." });
    } catch (e) {
      setMsg({ ok: false, text: explainNearError(e) });
    } finally {
      busyRef.current = false;
      setBusy(false);
      onDone();
    }
  };
  if (state.phase === "Graduated") {
    return (
      <section className="glass space-y-2 p-4 text-sm" aria-labelledby="nm-grad">
        <h2 id="nm-grad" className="font-medium">Graduated</h2>
        {poolUrl ? <p>Trade on <a className="text-acc hover:underline" href={poolUrl} target="_blank" rel="noreferrer">Ref Finance pool #{g?.pool_id} ↗</a></p> : <p className="text-mut">Trade on Ref Finance.</p>}
        {g && (
          <dl className="grid grid-cols-2 gap-2 text-xs">
            <div><dt className="text-mut">Pool NEAR</dt><dd className="num">{formatNear(BigInt(g.pool_near), 4)}</dd></div>
            <div><dt className="text-mut">Pool tokens</dt><dd className="num">{formatUnits(BigInt(g.pool_tokens), 6, 0)}</dd></div>
            <div><dt className="text-mut">Burned at graduation</dt><dd className="num">{formatUnits(BigInt(g.burned), 6, 0)}</dd></div>
            <div><dt className="text-mut">LP shares (locked)</dt><dd className="num">{formatUnits(BigInt(g.lp_shares), 24, 4)}</dd></div>
          </dl>
        )}
        <p className="text-[11px] text-mut">The LP shares stay with the token account, which has no access keys and no code path that removes liquidity: locked forever.</p>
      </section>
    );
  }
  return (
    <section className="glass space-y-2 p-4 text-sm" aria-labelledby="nm-grad">
      <h2 id="nm-grad" className="font-medium">Graduating</h2>
      <p className="text-mut">The curve sold out. The market is moving its raise into a fresh Ref Finance pool, one step at a time (settle, wrap, pool, deposit, add liquidity).</p>
      {g && <p className="text-xs text-mut">Step: <b className="text-fg">{g.step}</b>{g.in_flight ? " (in flight)" : ""} · attempt {g.attempt}{g.failures > 0 ? ` · ${g.failures} failed step${g.failures === 1 ? "" : "s"}` : ""}{g.pool_id != null ? ` · pool #${g.pool_id}` : ""}</p>}
      {g && !g.in_flight && (
        w.accountId ? (
          <button type="button" className="btn btn-primary w-full" disabled={busy || w.wrongNetwork} onClick={run}>
            {busy ? <span className="inline-flex items-center gap-2"><NearSpinner /> Confirm in your wallet…</span> : "Continue graduation"}
          </button>
        ) : <NearConnectList w={w} cfg={cfg} title="Anyone can push the next step: connect to continue" onError={(t) => setMsg({ ok: false, text: t })} />
      )}
      <p className="text-[11px] text-mut">continue_graduation is permissionless and idempotent; it costs only gas (300 TGas attached).{" "}
        <a className="text-acc hover:underline" href={nearExplorerUrl(cfg, "address", token)} target="_blank" rel="noreferrer">Market on explorer ↗</a></p>
      {msg && <p className={clsx("text-xs", msg.ok ? "text-up" : "text-danger")} role="status">{msg.text}</p>}
    </section>
  );
}

function FeesBox({ cfg, token, info, state, w, busyRef, onDone }: {
  cfg: NearConfig; token: string; info: NearMarketInfo; state: NearMarketState | null; w: NearWalletState; busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const creatorGross = state ? BigInt(state.creator_fees) : 0n;
  const treasuryRaw = state ? BigInt(state.treasury_fees) : 0n;
  const levyCreatorGross = state?.levy_creator ? BigInt(state.levy_creator) : 0n;
  const levyPlatformRaw = state?.levy_platform ? BigInt(state.levy_platform) : 0n;
  // Markets since 2026-10-17: the platform keeps `platform_share_bps` of the creator's part at
  // payout (shown net here, as claim_fees will pay it); `creator_settled` is paid as is.
  const shareBps = info.platform_share_bps ?? 0;
  const cShare = shareSplit(creatorGross, shareBps);
  const lShare = shareSplit(levyCreatorGross, shareBps);
  const creator = cShare.net + (state?.creator_settled ? BigInt(state.creator_settled) : 0n);
  const treasury = treasuryRaw + cShare.share;
  const levyCreator = lShare.net;
  const levyPlatform = levyPlatformRaw + lShare.share;
  const owed = creator + treasury + levyCreator + levyPlatform;
  const isCreator = !!w.accountId && w.accountId === info.creator;
  const claim = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMsg(null);
    try {
      await w.send(claimFeesTx(token));
      setMsg({ ok: true, text: `Paid ${formatNear(creator, 6)} NEAR to the creator and ${formatNear(treasury, 6)} NEAR to the treasury${levyCreator + levyPlatform > 0n ? `, plus the fee tokens to each receiver registered with the token` : ""}.` });
    } catch (e) {
      setMsg({ ok: false, text: explainNearError(e) });
    } finally {
      busyRef.current = false;
      setBusy(false);
      onDone();
    }
  };
  return (
    <section className="glass space-y-2 p-4 text-sm" aria-labelledby="nm-fees">
      <h2 id="nm-fees" className="font-medium">Fees</h2>
      <p className="text-xs text-mut">{(() => { const f = nearFees(info); return `Each trade pays ${pct(f.platformBps)} to the platform and ${pct(f.creatorBps)} to the creator`; })()} (fixed at launch; the platform fee can only go down).{shareBps > 0 ? ` The platform keeps ${pct(shareBps)} of the creator's part when it is paid out (owner-adjustable up to ${pct(info.max_platform_share_bps ?? 5000)}); the amounts below are what a claim pays now.` : ""} Fees wait in the market until claimed; claiming is open to anyone and always pays this market&apos;s own creator and treasury.{nearFees(info).onAnyApp ? " Fees taken by the token on Ref and other apps are in tokens; a token share is paid once its receiver is registered with the token." : ""}</p>
      <dl className="grid grid-cols-2 gap-2 text-xs">
        <div><dt className="text-mut">Creator, unclaimed</dt><dd className="num">{formatNear(creator, 6)} NEAR{levyCreator > 0n && <span className="block">{formatUnits(levyCreator, 6, 2)} {info.meta.symbol}</span>}</dd></div>
        <div><dt className="text-mut">Treasury, unclaimed</dt><dd className="num">{formatNear(treasury, 6)} NEAR{levyPlatform > 0n && <span className="block">{formatUnits(levyPlatform, 6, 2)} {info.meta.symbol}</span>}</dd></div>
      </dl>
      {w.accountId && (
        <button type="button" className={clsx("btn w-full", isCreator && "btn-primary")} disabled={busy || owed === 0n || w.wrongNetwork} onClick={claim}>
          {busy ? <span className="inline-flex items-center gap-2"><NearSpinner /> Confirm in your wallet…</span> : owed === 0n ? "Nothing to claim" : isCreator && levyCreator === 0n ? `Claim ${formatNear(creator, 6)} NEAR` : "Pay out the accrued fees"}
        </button>
      )}
      {msg && <p className={clsx("text-xs", msg.ok ? "text-up" : "text-danger")} role="status">{msg.text}</p>}
      <p className="text-[10px] text-mut">Treasury <span className="font-mono">{shortNear(info.treasury)}</span> · {cfg.label}</p>
    </section>
  );
}
