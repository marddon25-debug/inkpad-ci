"use client";
// The market page of an UniPad Tron token (/token/<T-address>?chain=tron-nile). Everything is
// read from TronGrid in the browser: the curve (curveState / getLaunch), the token's own fields,
// trades and candles from the pad's CurveTrade events, holders from the token's Transfer events.
// Quotes are the pad's own quoteBuy / quoteSell views; after graduation, SunSwap v2's
// getAmountsOut less the token's transfer tax. THE APP FEE IS ATOMIC where the network has a
// TronFeeRouter (lib/tron/feeRouter.ts, owner decision 6): every trade - curve AND SunSwap v2 - goes
// through the router, which takes the on-chain app fee (default 0.3%, cap 1%) in the SAME
// transaction, min-out on the net. Without a router, a graduated trade pays the app fee as a TRX
// transfer after it confirms (lib/tron/appFee.ts) and curve trades pay none. Every trade is simulated as the connected wallet
// first (its energy and TRX burn are shown), built by TronGrid, checked, signed by TronLink,
// checked again and broadcast by this page. Loaded dynamically (ssr:false).
import { useEffect, useMemo, useRef, useState } from "react";
import { useChartRate } from "@/lib/client/useChartRate";
import Link from "next/link";
import clsx from "clsx";
import { decodeFunctionResult, type Abi, type Hex } from "viem";
import { tronExplorerUrl, tronLive, type TronConfig } from "@/lib/chains";
import { isTronAddress, shortTron } from "@/lib/tron/address";
import { formatUnits, mcapTrx, parseUnits, priceTrx, progressBps, withSlippage, type CurveState } from "@/lib/tron/curve";
import { readHolders, readTokenTrades, type CurveTradeRow, type Holder } from "@/lib/tron/events";
import { fromTronTrades } from "@/lib/chartAdapters";
import { gridFor } from "@/lib/tron/grid";
import {
  approveCall, buyTrxCall, deadlineIn, feeDisclosure, quoteBuyOnChain, quoteSellOnChain, readAllowance, readCurveState, readLaunch, readPadInfo,
  readPlatformFeeBps, readTokenBalance, readTokenMeta, readTotalFeeBps, routerAmountOut, routerBuyCall, routerSellCall, sellTrxCall,
  type EncodedCall, type LaunchView, type PadInfo, type TokenMeta,
} from "@/lib/tron/pad";
import { estimateCall, GRADUATION_ENERGY, prepareCall, sendTrxTransfer, signSendConfirm, TRADE_FEE_CAP_SUN, type FeeEstimate } from "@/lib/tron/tx";
import { APP_SWAP_FEE_BPS, APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { dexBuySplit, dexSellFee, routerSellProceeds, tronFeeRecipient } from "@/lib/tron/appFee";
import {
  appFeeLine, atomicBuySplit, atomicSellSplit, frBuyCurveCall, frBuyPairCall, frSellCurveCall, frSellPairCall, hasFeeRouter, platformShareLine,
  readAppFeeBps, readFeeRouterPad, readPlatformShareBps, readPlatformSupplyBps, TRON_LP_LOCK_DISCLOSURE,
} from "@/lib/tron/feeRouter";
import { tronFeeRouterAbi } from "@/lib/tron/abi/tronFeeRouter";
import { useTronWallet, type TronWalletState } from "@/lib/tron/wallet";
import { tronLaunchpadAbi } from "@/lib/tron/abi/tronLaunchpad";
import { resolveSolTokenUri } from "@/lib/sol/meta";
import { useNativeUsd, usd } from "@/components/dev/devUi";
import { ProgressBar } from "@/components/ui";
import { PriceChart } from "@/components/PriceChart";
import { fmtPrice, timeAgo } from "@/lib/format";
import { TronAccountBar, TronConnect, TronSpinner, useTrxBalance } from "./TronWallet";
import { TronRewards } from "./TronRewards";
import { TronBulkBuy } from "./TronBundle";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";

const SLIPPAGE = [100, 300, 500, 1000];
/** A custom slippage from the gear, kept inside 0.01% to 50%. */
const clampSlip = (bps: number) => Math.min(5_000, Math.max(1, Math.round(bps)));
/** TRX kept back on a buy for network fees. */
const BUY_RESERVE = 30_000_000n;
const pct = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
const trx = (sun: bigint, frac = 4) => `${formatUnits(sun, 6, frac)} TRX`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function TronMarket({ cfg, token }: { cfg: TronConfig; token: string }) {
  if (!tronLive(cfg)) {
    return (
      <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm text-mut" role="status">
        <p className="font-medium text-fg">{cfg.label} is being deployed.</p>
        <p>The UniPad Tron pad is not live on {cfg.network === "mainnet" ? "Tron mainnet" : "Nile"} yet, so there is no market to show. Token pages open here as soon as it is.</p>
      </div>
    );
  }
  if (!isTronAddress(token)) return <div className="glass mx-auto max-w-xl p-5 text-sm text-warn">That is not a Tron token address.</div>;
  return <Market cfg={cfg} token={token} />;
}

interface View { curve: CurveState; launch: LaunchView }

function Market({ cfg, token }: { cfg: TronConfig; token: string }) {
  const grid = gridFor(cfg.fullHost);
  const w = useTronWallet(cfg);
  const [tick, setTick] = useState(0);
  const trxBal = useTrxBalance(cfg, w.address, tick);
  const px = useNativeUsd("TRX")?.usd ?? 0;
  const busyRef = useRef(false);

  const [meta, setMeta] = useState<{ value?: TokenMeta; error?: string } | null>(null);
  const [pad, setPad] = useState<PadInfo | null>(null);
  useEffect(() => {
    let live = true;
    readTokenMeta(grid, token).then((value) => { if (live) setMeta({ value }); }, (e) => { if (live) setMeta({ error: errText(e) }); });
    readPadInfo(grid, cfg.pad).then((v) => { if (live) setPad(v); }, () => {});
    return () => { live = false; };
  }, [grid, token, cfg.pad]);
  const m = meta?.value ?? null;

  // This launch's OWN on-chain platform fee (pad v3.2: lower-only, so re-read after every trade).
  const [platformFee, setPlatformFee] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    readPlatformFeeBps(grid, token).then((v) => { if (live) setPlatformFee(v); }, () => {});
    return () => { live = false; };
  }, [grid, token, tick]);

  // The fee router's live app fee (atomic path) and the owner hub's platform share of creator fees.
  // A router that is not THIS pad's, or unreadable, means the atomic path is off (never a guess).
  const [appBps, setAppBps] = useState<number | null>(null);
  const [shareBps, setShareBps] = useState<number | null>(null);
  // This launch's own platform allocation (stamped at creation, never changes).
  const [supplyBps, setSupplyBps] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    readPlatformSupplyBps(grid, cfg.pad, token).then((v) => { if (live) setSupplyBps(v); }, () => {});
    return () => { live = false; };
  }, [grid, cfg.pad, token]);
  useEffect(() => {
    let live = true;
    if (hasFeeRouter(cfg)) {
      void (async () => {
        try {
          if ((await readFeeRouterPad(grid, cfg.feeRouter)) !== cfg.pad) throw new Error("fee router belongs to another pad");
          const b = await readAppFeeBps(grid, cfg.feeRouter);
          if (live) setAppBps(b);
        } catch { if (live) setAppBps(null); }
      })();
    }
    readPlatformShareBps(grid, cfg.pad).then((v) => { if (live) setShareBps(v); }, () => {});
    return () => { live = false; };
  }, [grid, cfg, tick]);

  // Curve + launch: every 15 s and after each trade. A failed refresh keeps the last read.
  const [view, setView] = useState<{ value?: View; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const read = async () => {
      if (busyRef.current) return;
      try {
        const launch = await readLaunch(grid, cfg.pad, token);
        const curve = await readCurveState(grid, cfg.pad, token);
        if (live) setView({ value: { launch, curve } });
      } catch (e) {
        if (live) setView((p) => ({ value: p?.value, error: errText(e) }));
      }
    };
    void read();
    const t = setInterval(read, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [grid, cfg.pad, token, tick]);
  const v = view?.value ?? null;

  const [art, setArt] = useState<{ image: string; description: string } | null>(null);
  useEffect(() => {
    if (!m?.metadataURI) return;
    let live = true;
    resolveSolTokenUri(m.metadataURI).then((r) => { if (live) setArt(r); });
    return () => { live = false; };
  }, [m?.metadataURI]);

  const [trades, setTrades] = useState<{ list: CurveTradeRow[]; complete: boolean; error?: string } | null>(null);
  useEffect(() => {
    if (!m) return;
    let live = true;
    const read = () => readTokenTrades(grid, cfg.pad, token, { sinceMs: Math.max(0, m.launchTime * 1000 - 60_000), feeRouter: hasFeeRouter(cfg) ? cfg.feeRouter : undefined }).then(
      (r) => { if (live) setTrades({ list: r.trades, complete: r.complete }); },
      (e) => { if (live) setTrades((p) => ({ list: p?.list ?? [], complete: p?.complete ?? false, error: errText(e) })); });
    void read();
    // 15 s while the page is looked at (confirmed trades trail the chain by about a minute anyway);
    // nothing while the tab is hidden.
    const t = setInterval(() => { if (!document.hidden) void read(); }, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [grid, cfg, token, m, tick]);
  // Each trade at its exact time, in USD when TRX's price answered (else TRX); the creator's own marked.
  const rate = useChartRate(px, "trx");
  const chartTrades = useMemo(() => fromTronTrades(trades?.list ?? [], rate > 0 ? rate : 1, rate), [trades, rate]);
  const devs = useMemo(() => new Set(m?.creator ? [m.creator.toLowerCase()] : []), [m?.creator]);

  const [tokBal, setTokBal] = useState<bigint | null>(null);
  useEffect(() => {
    if (!w.address) { setTokBal(null); return; }
    let live = true;
    readTokenBalance(grid, token, w.address).then((b) => { if (live) setTokBal(b); }, () => { if (live) setTokBal(null); });
    return () => { live = false; };
  }, [grid, token, w.address, tick]);

  if (!view || !meta) return <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Reading the market from {cfg.label}…</div>;
  if (!v || !m) {
    return (
      <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm" role="status">
        <p className="text-warn">{meta.error || view.error || `No UniPad market for this token on ${cfg.label}.`}</p>
        <p className="break-all font-mono text-xs text-mut">{token}</p>
      </div>
    );
  }
  const c = v.curve;
  const L = v.launch;
  if (L.mode !== 1 || c.gradTarget === 0n) {
    return <div className="glass mx-auto max-w-xl p-5 text-sm text-warn">This token is not an UniPad Tron curve launch on {cfg.label}.</div>;
  }
  const price = priceTrx(c.virtualBase, c.virtualToken);
  const mcap = mcapTrx(c.virtualBase, c.virtualToken);
  const prog = progressBps(c);

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <Link href="/dev" className="text-xs text-mut hover:text-fg">← Pro launch</Link>
      <header className="glass flex flex-wrap items-center gap-4 p-4">
        <TokenAvatar src={art?.image} symbol={m.symbol} address={token} size={64} square />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{m.name} <span className="text-base text-mut">${m.symbol}</span></h1>
          <p className="truncate font-mono text-xs text-mut">{token}</p>
          {art?.description && <p className="mt-1 line-clamp-2 text-sm text-mut">{art.description}</p>}
        </div>
        <span className="chip border-[#ff060a]/40 bg-[#ff060a]/10 text-[#ff6b6e]"><ChainLogo bare chainKey={cfg.key} label={cfg.label} size={12} /> {cfg.label}</span>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="tm-stats">
            <h2 id="tm-stats" className="font-medium">Market</h2>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              <div><dt className="text-mut">Price</dt><dd className="num">{fmtPrice(price)} TRX{px > 0 && <span className="block text-xs text-mut">${fmtPrice(price * px)}</span>}</dd></div>
              <div><dt className="text-mut">Market cap</dt><dd className="num">{Math.round(mcap).toLocaleString("en-US")} TRX{px > 0 && <span className="block text-xs text-mut">{usd(mcap * px)}</span>}</dd></div>
              <div><dt className="text-mut">{c.graduated ? "Raised" : "Real liquidity"}</dt><dd className="num">{trx(c.realBase, 2)}{px > 0 && <span className="block text-xs text-mut">{usd((Number(c.realBase) / 1e6) * px)}</span>}</dd></div>
              <div><dt className="text-mut">Creator tax</dt><dd className="num">{pct(L.baseTaxBps)}{L.launchTaxBps > L.baseTaxBps && <span className="block text-xs text-mut">launch tax {pct(L.launchTaxBps)} over {Math.round(L.launchTaxDuration / 3600)}h</span>}</dd></div>
              <div><dt className="text-mut">Platform fee</dt><dd className="num">{platformFee !== null ? pct(platformFee) : "-"}<span className="block text-xs text-mut">on chain, every route</span></dd></div>
              <div><dt className="text-mut">LP at graduation</dt><dd className="num">{pad?.v3lpOff ? (L.unlockTime > 0n ? `Locked to the platform until ${new Date(Number(L.unlockTime) * 1000).toLocaleDateString()}` : `Locked 90 days, then the platform's`) : L.lpMode === 1 ? "Burned (locked forever)" : "Locked"}</dd></div>
              {supplyBps !== null && <div><dt className="text-mut">Platform allocation</dt><dd className="num">{pct(supplyBps)}<span className="block text-xs text-mut">of supply, {c.graduated ? "released at graduation" : "held until graduation"}</span></dd></div>}
              {shareBps !== null && <div><dt className="text-mut">Platform share</dt><dd className="num">{pct(shareBps)}<span className="block text-xs text-mut">of creator fees</span></dd></div>}
              {appBps !== null && <div><dt className="text-mut">App fee</dt><dd className="num">{pct(appBps)}<span className="block text-xs text-mut">in the trade&apos;s own tx</span></dd></div>}
            </dl>
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-mut">
                <span>{c.graduated ? `Graduated: trading on SunSwap ${L.gradV2 ? "v2" : "v3"}` : `Curve: ${trx(c.realBase, 0)} of ${trx(c.gradTarget, 0)} raised`}</span>
                <span className="num">{(prog / 100).toFixed(1)}%</span>
              </div>
              <ProgressBar bps={prog} />
            </div>
            {platformFee !== null && (
              <p className="text-xs text-mut">
                {feeDisclosure(platformFee, L.baseTaxBps)} The token charges both on the curve and on its SunSwap v2 pair (any router or aggregator), buys and sells.
                {L.launchTaxBps > L.baseTaxBps ? ` During the anti-snipe window the creator tax starts at ${pct(L.launchTaxBps)} and steps down; the extra goes to the platform.` : ""}
                {" "}The platform fee can only ever be lowered.
                {shareBps !== null ? ` ${platformShareLine(shareBps)}.` : ""}
                {pad?.v3lpOff ? ` ${TRON_LP_LOCK_DISCLOSURE}.` : ""}
              </p>
            )}
            {view.error && <p className="text-[11px] text-mut">Couldn&apos;t refresh the market ({view.error}); showing the last read.</p>}
          </section>

          <section className="glass space-y-2 p-4" aria-labelledby="tm-chart">
            <h2 id="tm-chart" className="font-medium">Price (curve trades, {px > 0 ? "USD" : "TRX"})</h2>
            {chartTrades.length > 0 ? <PriceChart trades={chartTrades} dev={devs} usd={px > 0} quote={rate > 0 ? { symbol: "TRX", usd: rate } : null} /> : <p className="text-sm text-mut">{trades ? "No curve trades yet." : "Reading trades…"}</p>}
          </section>

          <section className="glass space-y-2 p-4" aria-labelledby="tm-trades">
            <h2 id="tm-trades" className="font-medium">Recent trades</h2>
            {!trades ? <p className="text-sm text-mut">Reading trades…</p> : trades.list.length === 0 ? <p className="text-sm text-mut">{trades.error ? `Couldn't read trades (${trades.error}).` : "No trades yet."}</p> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left text-xs text-mut"><tr><th className="py-1">Side</th><th>TRX</th><th>{m.symbol}</th><th>Price</th><th>Trader</th><th>When</th></tr></thead>
                  <tbody>
                    {[...trades.list].reverse().slice(0, 30).map((t, i) => (
                      <tr key={`${t.txid}:${i}`} className="border-t border-line">
                        <td className={clsx("py-1", t.isBuy ? "text-up" : "text-down")}>{t.isBuy ? "Buy" : "Sell"}</td>
                        <td>{formatUnits(t.baseAmount, 6, 2)}</td>
                        <td>{formatUnits(t.tokenAmount, 18, 0)}</td>
                        <td>{fmtPrice(t.priceTrx)}</td>
                        <td>{devs.has(t.trader.toLowerCase()) && <span className={clsx("mr-1 rounded px-1 text-[10px] font-bold", t.isBuy ? "bg-warn/15 text-warn" : "bg-down/15 text-down")}>DEV</span>}<a className="font-mono text-xs text-acc hover:underline" href={tronExplorerUrl(cfg, "transaction", t.txid)} target="_blank" rel="noreferrer">{shortTron(t.trader)}</a></td>
                        <td className="text-xs text-mut">{timeAgo(t.timestamp)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {trades?.error && trades.list.length > 0 && <p className="text-[11px] text-mut">Couldn&apos;t refresh trades ({trades.error}).</p>}
            <p className="text-[10px] text-mut">Confirmed trades only (about a minute behind). Buy amounts in {m.symbol} are before tax.</p>
          </section>

          <HoldersBox cfg={cfg} token={token} launch={L} meta={m} pad={pad} />
        </div>

        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="tm-trade">
            <h2 id="tm-trade" className="label">Trade · {cfg.label}</h2>
            {w.address ? <TronAccountBar cfg={cfg} w={w} balance={trxBal} /> : null}
            <TradeBox cfg={cfg} token={token} view={v} w={w} trxBal={trxBal} tokBal={tokBal} symbol={m.symbol} feeTo={tronFeeRecipient(pad?.feeRecipient)} appBps={appBps} platformFee={platformFee} busyRef={busyRef} onDone={() => setTick((t) => t + 1)} />
          </section>
          {!c.graduated && w.address && (
            <TronBulkBuy cfg={cfg} token={token} curve={c} launch={L} createdAt={m.launchTime} tradeFeeBps={platformFee} appFeeBps={appBps}
              w={w} trxBal={trxBal} busyRef={busyRef} onDone={() => setTick((t) => t + 1)} />
          )}
          <TronRewards cfg={cfg} token={token} symbol={m.symbol} creator={m.creator} w={w} tick={tick} onDone={() => setTick((t) => t + 1)} />
          <section className="glass space-y-1 p-4 text-xs text-mut">
            <p>Creator <a className="font-mono text-acc hover:underline" href={tronExplorerUrl(cfg, "address", m.creator)} target="_blank" rel="noreferrer">{shortTron(m.creator)}</a></p>
            <p>
              <a className="text-acc hover:underline" href={tronExplorerUrl(cfg, "token20", token)} target="_blank" rel="noreferrer">Token on Tronscan ↗</a>
              {" · "}<a className="text-acc hover:underline" href={tronExplorerUrl(cfg, "address", L.pool)} target="_blank" rel="noreferrer">SunSwap pair ↗</a>
            </p>
            {!c.graduated && <p>The pair address is reserved at launch and only gets liquidity at graduation.</p>}
          </section>
        </div>
      </div>
    </div>
  );
}

function HoldersBox({ cfg, token, launch, meta, pad }: { cfg: TronConfig; token: string; launch: LaunchView; meta: TokenMeta; pad: PadInfo | null }) {
  const grid = gridFor(cfg.fullHost);
  const [n, setN] = useState(0);
  const [state, setState] = useState<{ list: Holder[]; complete: boolean; error?: string } | null>(null);
  const labels = useMemo(() => {
    const l: Record<string, string> = { [cfg.pad]: "Bonding curve", [launch.pool]: "SunSwap pair" };
    if (pad?.feeRecipient) l[pad.feeRecipient] = "Platform fees";
    if (launch.vault && isTronAddress(launch.vault) && launch.vault !== "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb") l[launch.vault] = "Rewards vault";
    return l;
  }, [cfg.pad, launch.pool, launch.vault, pad?.feeRecipient]);
  useEffect(() => {
    let live = true;
    readHolders(grid, token, labels, { sinceMs: Math.max(0, meta.launchTime * 1000 - 60_000) }).then(
      (r) => { if (live) setState({ list: r.holders, complete: r.complete }); },
      (e) => { if (live) setState((p) => ({ list: p?.list ?? [], complete: false, error: errText(e) })); });
    return () => { live = false; };
  }, [grid, token, labels, meta.launchTime, n]);
  const wallets = state?.list.filter((h) => !h.label) ?? [];
  return (
    <section className="glass space-y-2 p-4" aria-labelledby="tm-holders">
      <div className="flex items-center justify-between">
        <h2 id="tm-holders" className="font-medium">Holders{state ? ` · ${wallets.length}` : ""}</h2>
        <button type="button" className="text-xs text-acc hover:underline" onClick={() => setN((x) => x + 1)}>Refresh</button>
      </div>
      {!state ? <p className="text-sm text-mut">Reading transfers…</p> : state.list.length === 0 ? <p className="text-sm text-mut">{state.error ? `Couldn't read holders (${state.error}).` : "No holders yet."}</p> : (
        <ol className="space-y-1 text-sm">
          {state.list.slice(0, 20).map((h, i) => (
            <li key={h.address} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                <span className="mr-2 text-xs text-mut">{i + 1}.</span>
                <a className="font-mono text-xs text-acc hover:underline" href={tronExplorerUrl(cfg, "address", h.address)} target="_blank" rel="noreferrer">{shortTron(h.address)}</a>
                {h.label && <span className="ml-2 chip-mut">{h.label}</span>}
                {h.address === meta.creator && <span className="ml-2 chip-mut">Creator</span>}
              </span>
              <span className="num shrink-0 text-xs">{(h.share * 100).toFixed(2)}%</span>
            </li>
          ))}
        </ol>
      )}
      {state && !state.complete && <p className="text-[11px] text-mut">Built from the most recent transfers only; older history was not read.</p>}
    </section>
  );
}

interface Quote { key: string; out?: bigint; spent?: bigint; fee?: FeeEstimate; needsApproval?: boolean; error?: string }

function TradeBox({ cfg, token, view, w, trxBal, tokBal, symbol, feeTo, appBps, platformFee, busyRef, onDone }: {
  cfg: TronConfig; token: string; view: View; w: TronWalletState; trxBal: bigint | null; tokBal: bigint | null; symbol: string;
  /** The pad's feeRecipient as last read (display only; re-read live before any fee is sent). */
  feeTo: string | null;
  /** The fee router's live app fee (bps), or null = no atomic path on this network. */
  appBps: number | null;
  /** This launch's on-chain platform fee (bps) as last read, null = unread. Display only. */
  platformFee: number | null;
  busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const grid = gridFor(cfg.fullHost);
  const onCurve = !view.curve.graduated;
  const viaRouter = view.curve.graduated && view.launch.gradV2;
  // ATOMIC: every trade goes through the fee router, which takes the app fee in the same tx.
  const atomic = hasFeeRouter(cfg) && appBps !== null;
  const bps = atomic ? (appBps as number) : 0;
  const spender = atomic ? cfg.feeRouter : onCurve ? cfg.pad : cfg.sunswapV2Router;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(300);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ txid: string; text: string } | null>(null);
  const [qtick, setQtick] = useState(0);
  const decimals = side === "buy" ? 6 : 18;
  const raw = parseUnits(amt, decimals);
  const who = w.address;
  const key = `${side}:${raw ?? ""}:${who ?? ""}:${w.chainId ?? ""}:${qtick}:${view.curve.graduated}:${feeTo ?? ""}:${atomic ? bps : "x"}`;
  // The post-trade app fee (no fee router; graduated SunSwap trades only): a buy trades `net`, a
  // sell pays it from the proceeds. With the router the fee is atomic and this is null.
  const appFeeTo = viaRouter && !atomic ? feeTo : null;
  const buySplit = side === "buy" && raw !== null && raw > 0n ? (atomic ? atomicBuySplit(raw, bps) : dexBuySplit(raw, appFeeTo)) : null;
  /** What actually goes into the trade: the buy's net of the app fee, else the typed amount. */
  const tradeIn = buySplit ? buySplit.net : raw;
  const [quote, setQuote] = useState<Quote | null>(null);
  useEffect(() => { setDone(null); setError(""); }, [who]);
  // The token's live total fee (platform + creator tax, the rate the quotes apply), for the fee
  // line only; unread shows "Unread".
  const [totalFee, setTotalFee] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    readTotalFeeBps(grid, token).then((v) => { if (live) setTotalFee(v); }, () => { if (live) setTotalFee(null); });
    return () => { live = false; };
  }, [grid, token, qtick]);

  /** The expected output for `amount` right now (net of tax), and the trade call at `minOut`. */
  async function quoteOut(s: "buy" | "sell", amount: bigint): Promise<bigint> {
    if (onCurve) {
      return s === "buy" ? (await quoteBuyOnChain(grid, cfg.pad, token, amount)).tokensOutNet : await quoteSellOnChain(grid, cfg.pad, token, amount);
    }
    // SunSwap v2: the token levies its fee on pair transfers (in on a sell, out on a buy).
    const feeBps = BigInt(await readTotalFeeBps(grid, token));
    if (s === "buy") return ((await routerAmountOut(grid, cfg.sunswapV2Router, amount, cfg.wtrx, token)) * (10000n - feeBps)) / 10000n;
    return routerAmountOut(grid, cfg.sunswapV2Router, (amount * (10000n - feeBps)) / 10000n, token, cfg.wtrx);
  }
  /** The floor a trade is sent with: on an atomic SELL it binds the TRX the trader receives (after
   *  the app fee), which is what TronFeeRouter checks. */
  function minFor(s: "buy" | "sell", out: bigint): bigint {
    return atomic && s === "sell" ? withSlippage(atomicSellSplit(out, bps).receive, slip) : withSlippage(out, slip);
  }
  /** `amount` is what the WALLET spends/sells: on an atomic buy the GROSS TRX (the router takes the
   *  fee out of it), otherwise what trades. */
  function tradeCall(s: "buy" | "sell", amount: bigint, minOut: bigint, to: string): { contract: string; call: EncodedCall; callValue: bigint } {
    const dl = deadlineIn(300);
    if (atomic) {
      if (s === "buy") return { contract: cfg.feeRouter, call: onCurve ? frBuyCurveCall(token, minOut, dl) : frBuyPairCall(token, minOut, dl), callValue: amount };
      return { contract: cfg.feeRouter, call: onCurve ? frSellCurveCall(token, amount, minOut, dl) : frSellPairCall(token, amount, minOut, dl), callValue: 0n };
    }
    if (onCurve) {
      return s === "buy" ? { contract: cfg.pad, call: buyTrxCall(token, minOut, dl), callValue: amount } : { contract: cfg.pad, call: sellTrxCall(token, amount, minOut, dl), callValue: 0n };
    }
    return s === "buy"
      ? { contract: cfg.sunswapV2Router, call: routerBuyCall(cfg.wtrx, token, minOut, to, dl), callValue: amount }
      : { contract: cfg.sunswapV2Router, call: routerSellCall(cfg.wtrx, token, amount, minOut, to, dl), callValue: 0n };
  }

  // Quote (+ simulated network cost when a wallet is connected), 400 ms debounce.
  useEffect(() => {
    if (raw === null || raw === 0n || (!onCurve && !viaRouter)) { setQuote(null); return; }
    let live = true;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const out = await quoteOut(side, tradeIn ?? raw);
          let fee: FeeEstimate | undefined;
          let needsApproval = false;
          if (who && !w.wrongNetwork) {
            if (side === "sell") needsApproval = (await readAllowance(grid, token, who, spender)) < raw;
            const spec = needsApproval
              ? { owner: who, contract: token, call: approveCall(spender, raw), callValue: 0n }
              : { owner: who, ...tradeCall(side, atomic ? raw : tradeIn ?? raw, minFor(side, out), who) };
            fee = await estimateCall(grid, spec, TRADE_FEE_CAP_SUN);
          }
          if (live) setQuote({ key, out, fee, needsApproval });
        } catch (e) {
          if (live) setQuote({ key, error: errText(e) });
        }
      })();
    }, 200);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, slip]);

  const cur = quote && quote.key === key ? quote : null;
  const minOut = cur?.out !== undefined ? withSlippage(cur.out, slip) : undefined;
  // A sell's app fee comes off the TRX it returns; the router's own minimum stays the gross number.
  const sellFee = side === "sell" && cur?.out !== undefined ? (atomic ? atomicSellSplit(cur.out, bps) : dexSellFee(cur.out, appFeeTo)) : null;
  const appFeeShown = side === "buy" ? buySplit?.fee ?? 0n : sellFee?.fee ?? 0n;
  const held = side === "buy" ? trxBal : tokBal;
  const room = held === null ? null : side === "buy" ? (held > BUY_RESERVE ? held - BUY_RESERVE : 0n) : held;
  const short = room !== null && raw !== null && raw > room;

  // A curve buy that could become the graduating one (another buy landing first can make it so)
  // is priced for graduation: on TVM an energy-starved graduation fails outright (no 63/64 rule).
  const nearGraduation = onCurve && side === "buy" && raw !== null &&
    (view.curve.realBase * 4n >= view.curve.gradTarget * 3n || view.curve.realBase + raw >= view.curve.gradTarget);

  async function send(spec: { owner: string; contract: string; call: EncodedCall; callValue: bigint }, sign: (tx: never) => Promise<never>, label: string) {
    setStage(`${label}: simulating…`);
    const prepared = await prepareCall(grid, spec, TRADE_FEE_CAP_SUN, label === "Buy" && nearGraduation ? GRADUATION_ENERGY : 0);
    setStage(`${label}: confirm in TronLink (fee limit ${trx(prepared.fee.feeLimitSun, 2)})…`);
    return signSendConfirm(grid, prepared, sign as never, { onSent: () => setStage(`${label}: sent, waiting for the block…`) });
  }

  async function submit() {
    if (busyRef.current || raw === null || !cur || cur.error || minOut === undefined || minOut <= 0n) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setDone(null);
    try {
      const signer = w.capture();
      if (side === "sell") {
        const allowance = await readAllowance(grid, token, signer.address, spender);
        if (allowance < raw) {
          await send({ owner: signer.address, contract: token, call: approveCall(spender, raw), callValue: 0n }, signer.sign as never, "Approve");
        }
      }
      if (atomic) {
        // ONE transaction: the fee router takes the app fee at its LIVE on-chain rate (re-read now),
        // and the floor binds what the wallet receives.
        const liveBps = await readAppFeeBps(grid, cfg.feeRouter);
        const net = side === "buy" ? atomicBuySplit(raw, liveBps).net : raw;
        const out = await quoteOut(side, net);
        const min = side === "buy" ? withSlippage(out, slip) : withSlippage(atomicSellSplit(out, liveBps).receive, slip);
        if (min <= 0n) throw new Error("That amount is too small to trade.");
        signer.check();
        const r = await send({ owner: signer.address, ...tradeCall(side, raw, min, signer.address) }, signer.sign as never, side === "buy" ? "Buy" : "Sell");
        let got = "";
        if (r.contractResult.length > 2) {
          try {
            const fn = side === "buy" ? (onCurve ? "buyCurve" : "buyPair") : onCurve ? "sellCurve" : "sellPair";
            const v = decodeFunctionResult({ abi: tronFeeRouterAbi as Abi, functionName: fn, data: r.contractResult as Hex }) as bigint;
            got = side === "buy" ? `${formatUnits(v, 18, 2)} ${symbol}` : trx(v, 6);
          } catch { /* fall back to the floor */ }
        }
        const burned = r.feeSun > 0n ? `; network fee ${trx(r.feeSun, 3)}` : "";
        const feeText = `; ${appFeeLine(liveBps).toLowerCase()} in the same transaction`;
        setDone({
          txid: r.txid,
          text: side === "buy" ? `Bought ${got || `at least ${formatUnits(min, 18, 2)} ${symbol}`} for ${trx(raw)}${feeText}${burned}.` : `Sold ${formatUnits(raw, 18, 2)} ${symbol} for ${got || `at least ${trx(min, 6)}`}${feeText}${burned}.`,
        });
        setAmt("");
        return;
      }
      // The app fee's recipient, read live (graduated trades only; unreadable = no fee, never a guess).
      let liveFeeTo: string | null = null;
      if (viaRouter) {
        try { liveFeeTo = tronFeeRecipient((await readPadInfo(grid, cfg.pad)).feeRecipient); } catch { liveFeeTo = null; }
      }
      const split = side === "buy" ? dexBuySplit(raw, liveFeeTo) : { fee: 0n, net: raw };
      // A fresh quote at click time, of what actually trades: the minimum comes from it, never from
      // the displayed one (and on a buy never from the gross amount).
      const out = await quoteOut(side, split.net);
      const min = withSlippage(out, slip);
      if (min <= 0n) throw new Error("That amount is too small to trade.");
      signer.check();
      const r = await send({ owner: signer.address, ...tradeCall(side, split.net, min, signer.address) }, signer.sign as never, side === "buy" ? "Buy" : "Sell");
      // The trade is confirmed: only now does the app fee go out (a failed trade never costs one).
      let feeText = "";
      if (liveFeeTo) {
        const fee = side === "buy" ? split.fee : dexSellFee(routerSellProceeds(r.logs, cfg.wtrx, cfg.sunswapV2Router) ?? min, liveFeeTo).fee;
        if (fee > 0n) {
          try {
            setStage(`App fee ${APP_SWAP_FEE_LABEL}: confirm the ${trx(fee, 6)} transfer in TronLink…`);
            await sendTrxTransfer(grid, signer.address, liveFeeTo, fee, signer.sign as never);
            feeText = `; app fee ${trx(fee, 6)}`;
          } catch (e) {
            setError(`The trade went through, but the ${APP_SWAP_FEE_LABEL} app fee (${trx(fee, 6)}) was not sent: ${errText(e)}`);
          }
        }
      }
      let got = "";
      if (onCurve && r.contractResult.length > 2) {
        try {
          const v = decodeFunctionResult({ abi: tronLaunchpadAbi as Abi, functionName: side === "buy" ? "buyTrx" : "sellTrx", data: r.contractResult as Hex }) as bigint;
          got = side === "buy" ? `${formatUnits(v, 18, 2)} ${symbol}` : trx(v, 6);
        } catch { /* fall back to the quote */ }
      }
      const burned = r.feeSun > 0n ? `; network fee ${trx(r.feeSun, 3)}` : "";
      setDone({
        txid: r.txid,
        text: side === "buy" ? `Bought ${got || `at least ${formatUnits(min, 18, 2)} ${symbol}`} for ${trx(raw)}${feeText}${burned}.` : `Sold ${formatUnits(raw, 18, 2)} ${symbol} for ${got || `at least ${trx(min, 6)}`}${feeText}${burned}.`,
      });
      setAmt("");
    } catch (e) {
      setError(errText(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
      setStage("");
      setQtick((t) => t + 1);
      onDone();
    }
  }

  if (view.curve.graduated && !view.launch.gradV2) {
    return <p className="text-sm text-mut">This token graduated into a SunSwap v3 pool. Trade it on <a className="text-acc hover:underline" href="https://sun.io/" target="_blank" rel="noreferrer">SunSwap ↗</a>.</p>;
  }
  if (!w.address) return <TronConnect w={w} title="Connect TronLink to trade" onError={setError} />;
  const unit = side === "buy" ? "TRX" : symbol;
  const f = cur?.fee;
  // The one fee line: the token's on-chain platform fee and creator tax (both in the quote, on the
  // curve and on the SunSwap v2 pair) and this app's fee (the router's live rate in the same tx,
  // else the rate of the transfer after a graduated trade).
  const feeParts: FeePart[] | null = cur?.out === undefined ? null : [
    { label: "Creator tax", bps: totalFee !== null && platformFee !== null ? totalFee - platformFee : null },
    { label: "Platform fee", bps: platformFee },
    ...(atomic ? [{ label: "App fee", bps, amount: trx(appFeeShown, 6) }]
      : appFeeTo ? [{ label: "App fee", bps: APP_SWAP_FEE_BPS, amount: trx(appFeeShown, 6) }] : []),
  ];
  const details = [
    ...(appFeeTo && side === "buy" && buySplit && cur?.out !== undefined ? [{ label: "Swapped on SunSwap", value: trx(buySplit.net, 6) }] : []),
    ...(f && cur?.out !== undefined ? [{ label: `${cur.needsApproval ? "Approval network cost" : "Network cost"} (${f.energy.toLocaleString("en-US")} energy)`, value: `≈ ${trx(f.energyBurnSun, 3)} · limit ${trx(f.feeLimitSun, 1)}` }] : []),
  ];
  return (
    <div className="space-y-2.5">
      <div className="flex rounded-xl border border-white/[0.06] bg-black/20 p-1">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" disabled={busy} onClick={() => { setSide(s); setAmt(""); setDone(null); }} aria-pressed={side === s}
            className={clsx("flex-1 rounded-lg py-1.5 text-sm font-bold capitalize transition disabled:opacity-60", side === s ? (s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut hover:text-fg")}>{s}</button>
        ))}
      </div>
      <label className="block">
        <span className="flex items-center justify-between">
          <span className="label">{side === "buy" ? "You pay (TRX)" : `You sell (${symbol})`}</span>
          <span className="text-[11px] text-mut">{held === null ? "balance -" : `${formatUnits(held, decimals, 4)} ${unit}`}</span>
        </span>
        <input className="input mt-1" inputMode="decimal" autoComplete="off" maxLength={40} disabled={busy} value={amt} onChange={(e) => setAmt(e.target.value.trim())} placeholder="0.0" aria-invalid={amt !== "" && raw === null} />
      </label>
      <div className="grid grid-cols-4 gap-1">
        {[25, 50, 75, 100].map((p) => (
          <button key={p} type="button" disabled={room === null || busy} onClick={() => room !== null && setAmt(formatUnits((room * BigInt(p)) / 100n, decimals, decimals).replace(/,/g, ""))}
            className="rounded-md border border-white/10 py-1 text-[11px] text-mut transition hover:text-fg disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
        ))}
      </div>
      <TradeSummary
        receive={cur?.out === undefined ? null : side === "buy" ? `${formatUnits(cur.out, 18, 2)} ${symbol}` : trx(sellFee ? sellFee.receive : cur.out, 6)}
        loading={raw !== null && raw > 0n && !cur}
        fees={feeParts}
        minReceived={cur?.out === undefined ? null : side === "buy" ? `${formatUnits(minOut ?? 0n, 18, 2)} ${symbol}` : trx(atomic ? minFor("sell", cur.out) : dexSellFee(minOut ?? 0n, appFeeTo).receive, 6)}
        details={details}
        slippage={{ bps: slip, onChange: busy ? undefined : (b) => setSlip(clampSlip(b)), presets: SLIPPAGE }}
        via={viaRouter ? "SunSwap v2" : undefined}
        error={cur?.error ?? (raw === null && amt !== "" ? `Enter a ${unit} amount like 10 or 2.5.` : raw === 0n ? "Enter an amount above zero." : null)}
      >
        {cur?.needsApproval && <p className="text-[11px] text-mut">Needs one approval first (a second signature).</p>}
      </TradeSummary>
      {short && <p className="text-[11px] text-warn">{side === "buy" ? `Not enough TRX for that amount plus a ${trx(BUY_RESERVE, 0)} reserve for network fees.` : `You hold less ${symbol} than that.`}</p>}
      <button type="button" onClick={submit} disabled={busy || raw === null || !cur || !!cur.error || minOut === undefined || minOut <= 0n || short || w.wrongNetwork}
        className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")}>
        {busy && <TronSpinner />}
        {busy ? (stage || "Working…") : side === "buy" ? `Buy ${symbol}` : `Sell ${symbol}`}
      </button>
      {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
      {done && (
        <p className="rounded border border-up/30 bg-up/5 p-2 text-[11px] text-up" role="status">
          {done.text} <a className="underline" href={tronExplorerUrl(cfg, "transaction", done.txid)} target="_blank" rel="noreferrer">View ↗</a>
        </p>
      )}
    </div>
  );
}
