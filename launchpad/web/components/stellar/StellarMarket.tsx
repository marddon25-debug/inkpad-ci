"use client";
// The market page of an UniPad Stellar token (/token/<C…>?chain=stellar-testnet). The market,
// quotes and balances are read from the chain in the browser (simulated views, ledger entries);
// the chart, trade list and holders come from the server's durable event index (the RPC keeps
// only ~7 days of events). Before graduation it trades on the pad's curve with the pad's own
// quote; after, through the Soroswap pool. The app's 0.3% swap fee (lib/stellar/appFee.ts): on
// atomic-app-fee pads (2026-10-17+) every trade is ONE pad call that takes it in the same
// transaction (buy / sell on the curve, buy_pool / sell_pool after graduation); on earlier pads the
// curve pays none and a Soroswap trade pays it as an XLM transfer to the market's treasury after
// the trade. Every trade reports what executed (the call's return value) next to what was quoted.
// Loaded dynamically (ssr:false).
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { stellarExplorerUrl, stellarLive, isStellarContractShape, type StellarConfig } from "@/lib/chains";
import { TOTAL_SUPPLY, formatUnits, mcapXlm, parseUnits, poolBuyReceived, priceXlm, progressBps, raiseFor, soroswapAmountOut, withSlippage, type BuyQuote, type PoolBuyQuote, type PoolSellQuote, type SellQuote } from "@/lib/stellar/curve";
import {
  buyArgs, claimArgs, explain, prepareInvoke, quoteBuyOnChain, quoteBuyPoolOnChain, quoteSellOnChain, quoteSellPoolOnChain, readConfig, readMarket, readPair, readTokenBalances,
  routerAmountsOut, sellArgs, submitSigned, swapArgs, xlmToGraduateOnChain, type PairState,
} from "@/lib/stellar/pad";
import { StellarFeeNote, stellarShareLine } from "./StellarFees";
import type { StlConfig, StlMarketView } from "@/lib/stellar/codec";
import { rpcFor } from "@/lib/stellar/rpc";
import type { TradeRec } from "@/lib/stellar/history";
import { useStellarWallet, walletSign, type StellarWalletState } from "@/lib/stellar/wallet";
import { withBase } from "@/lib/basePath";
import { useNativeUsd, usd, liveUsd } from "@/components/dev/devUi";
import { fmtPrice } from "@/lib/format";
import { StellarAccountBar, StellarConnectList, StlSpinner, shortStl, useStellarAccount } from "./StellarWallet";
import { StellarChart } from "./StellarChart";
import { StellarHolders } from "./StellarHolders";
import { BundleWallets } from "@/components/bundle/BundleWallets";
import { describePlan, initialProgress, planBundle, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { quoteLegs, stellarBundleCapacity } from "@/lib/stellar/bundle";
import { filledLegs, filledSummary, isStellarRecipient, payStellarAppFee, payStellarBundleFee, runStellarChunks, stellarBurner, useStellarProjection } from "./StellarBundle";
import { appFeeOf, APP_SWAP_FEE_BPS, APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { atomicBuysAppFee, soroswapBuySplit, soroswapSellFee, stellarAtomicAppFeeBps, stellarFeeRecipient } from "@/lib/stellar/appFee";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";
import { LearnMore } from "@/components/LearnMore";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";

const SLIPPAGE = [50, 100, 200, 500];
/** A custom slippage from the gear, kept inside 0.01% to 50%. */
const clampSlip = (bps: number) => Math.min(5_000, Math.max(1, Math.round(bps)));
/** Soroswap's pool fee in bps, read off the library's own get_amount_out (the formula the router
 *  and the pad quote with), so the fee line never carries a retyped rate. */
const SOROSWAP_POOL_FEE_BPS = (() => {
  const x = 10n ** 12n;
  const deep = 10n ** 36n;
  return Number(((x - soroswapAmountOut(x, deep, deep)) * 10_000n) / x);
})();
/** XLM kept back on a buy for the network fee (a graduating buy costs several XLM). */
const FEE_RESERVE = 2n * 10_000_000n;
const pct = (bps: bigint | number) => `${(Number(bps) / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
const when = (ts: number) => new Date(ts * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export interface TradesState { trades: TradeRec[]; complete: boolean; error?: string; syncError?: string | null; gaps?: { from: number; to: number }[] }

export function StellarMarket({ cfg, token }: { cfg: StellarConfig; token: string }) {
  if (!stellarLive(cfg)) {
    return (
      <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm text-mut" role="status">
        <p className="font-medium text-fg">{cfg.label} is not live.</p>
        <p>The UniPad Stellar pad is not deployed on {cfg.network} yet, so there is no market to show.</p>
      </div>
    );
  }
  if (!isStellarContractShape(token)) return <div className="glass mx-auto max-w-xl p-5 text-sm text-warn">That is not a Stellar token contract address (C…).</div>;
  return <Market cfg={cfg} token={token} />;
}

function Market({ cfg, token }: { cfg: StellarConfig; token: string }) {
  const rpc = rpcFor(cfg);
  const w = useStellarWallet(cfg);
  const [tick, setTick] = useState(0);
  const acct = useStellarAccount(cfg, w.address, tick);
  const px = liveUsd(useNativeUsd("XLM")); // 0 unless a LIVE price answered (never the fixed anchor)
  const busyRef = useRef(false);

  const [view, setView] = useState<{ value?: StlMarketView | null; pair?: PairState | null; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const read = async () => {
      if (busyRef.current) return;
      try {
        const value = await readMarket(rpc, cfg, token);
        const pair = value?.market.graduated ? await readPair(rpc, cfg, value.market.pair) : null;
        if (live && !busyRef.current) setView({ value, pair });
      } catch (e) {
        if (live) setView((p) => ({ value: p?.value, pair: p?.pair, error: explain(e, cfg, "view") }));
      }
    };
    void read();
    const t = setInterval(read, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [rpc, cfg, token, tick]);

  const [trades, setTrades] = useState<TradesState | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => fetch(withBase(`/api/stellar/trades?chain=${cfg.key}&token=${token}`), { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
        if (live) setTrades({ trades: j.trades, complete: j.complete, syncError: j.syncError, gaps: j.gaps });
      })
      .catch((e) => { if (live) setTrades((p) => ({ trades: p?.trades ?? [], complete: false, error: e instanceof Error ? e.message : String(e) })); });
    void read();
    // 4 s while the page is looked at (a new trade reaches the list and the chart within one poll;
    // the answer is a few KB from the server's own index), nothing while the tab is hidden, one read
    // the moment it shows again.
    const t = setInterval(() => { if (!document.hidden) void read(); }, 4_000);
    const onVis = () => { if (!document.hidden) void read(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { live = false; clearInterval(t); document.removeEventListener("visibilitychange", onVis); };
  }, [cfg.key, token, tick]);

  const [tokBal, setTokBal] = useState<bigint | null>(null);
  useEffect(() => {
    if (!w.address) { setTokBal(null); return; }
    let live = true;
    readTokenBalances(rpc, token, [w.address]).then((m) => { if (live) setTokBal(m.get(w.address!) ?? 0n); }, () => { if (live) setTokBal(null); });
    return () => { live = false; };
  }, [rpc, token, w.address, tick]);

  // The pad's settings: whether it takes the app fee atomically (and the platform share of creator
  // fees, shown live). Trading waits for this read: the call's arguments depend on it.
  const [pad, setPad] = useState<{ config?: StlConfig; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    readConfig(rpc, cfg).then((config) => { if (live) setPad({ config }); }, (e) => { if (live) setPad({ error: explain(e, cfg, "view") }); });
    return () => { live = false; };
  }, [rpc, cfg, tick]);
  const padCfg = pad?.config ?? null;
  /** undefined while unknown; null = earlier pad (no app-fee argument); a number = atomic pad. */
  const appBps = padCfg ? stellarAtomicAppFeeBps(padCfg) : undefined;
  const shareBps = padCfg?.atomicAppFee ? padCfg.platformShareBps : null;

  const onDone = useCallback(() => setTick((t) => t + 1), []);

  if (!view) return <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Reading the market from {cfg.label}…</div>;
  const v = view.value;
  if (!v) {
    return (
      <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm" role="status">
        <p className="text-warn">{view.error ? `Couldn't read the market (${view.error}).` : `No UniPad market for this token on ${cfg.label}.`}</p>
        <p className="font-mono text-xs text-mut break-all">{token}</p>
      </div>
    );
  }
  const m = v.market;
  const meta = v.meta;
  const symbol = meta.symbol || "TOKEN";
  const supply = TOTAL_SUPPLY - m.burned;
  const pair = view.pair ?? null;
  const price = m.graduated ? (pair && pair.tokenReserve > 0n ? Number(pair.xlmReserve) / Number(pair.tokenReserve) : null) : priceXlm(m.vN, m.vT);
  const mcap = price === null ? null : m.graduated ? price * (Number(supply) / 1e7) : mcapXlm(m.vN, m.vT, supply);
  // this market's own curve (the platform's supply cut stamped at launch scales it)
  const progress = m.graduated ? 10_000 : progressBps(m.realTokens, m.curveSupply);
  const raise = raiseFor(m.virtualXlm, m.supplyCutBps);
  const lpLocked = pair ? pair.padLp === m.lp && m.lp > 0n : null;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <Link href="/stellar" className="text-xs text-mut hover:text-fg">← Stellar launches</Link>
      <header className="glass flex flex-wrap items-center gap-4 p-4">
        <TokenAvatar src={/^https:\/\//.test(meta.icon) ? meta.icon : ""} symbol={symbol} address={token} size={64} square />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{meta.name || "Unnamed token"} <span className="text-base text-mut">${symbol}</span></h1>
          <p className="truncate font-mono text-xs text-mut">{token}</p>
          {meta.description && <p className="mt-1 line-clamp-2 whitespace-pre-line text-sm text-mut">{meta.description}</p>}
          {meta.website && /^https:\/\//.test(meta.website) && <a className="text-xs text-acc hover:underline" href={meta.website} target="_blank" rel="noreferrer nofollow">{meta.website.replace(/^https:\/\//, "").slice(0, 60)} ↗</a>}
        </div>
        <div className="flex flex-col items-end gap-1">
          <span className="chip border-acc/40 bg-acc/10 text-acc"><ChainLogo bare chainKey={cfg.key} label={cfg.label} size={12} /> {cfg.label}</span>
          {m.graduated && <span className="chip border-up/40 bg-up/10 text-up" data-testid="stl-graduated">Graduated · Soroswap</span>}
        </div>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="stl-stats">
            <h2 id="stl-stats" className="font-medium">Market</h2>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              <div><dt className="text-mut">Price</dt><dd className="num" data-testid="stl-price">{price === null ? "couldn't read" : `${fmtPrice(price)} XLM`}{price !== null && px > 0 && <span className="block text-xs text-mut">${fmtPrice(price * px)}</span>}</dd></div>
              <div><dt className="text-mut">Market cap</dt><dd className="num">{mcap === null ? "couldn't read" : px > 0 ? usd(mcap * px) : <span title="USD price unavailable">{Math.round(mcap).toLocaleString("en-US")} XLM</span>}{mcap !== null && px > 0 && <span className="block text-xs text-mut">{Math.round(mcap).toLocaleString("en-US")} XLM</span>}</dd></div>
              <div><dt className="text-mut">{m.graduated ? "Pool XLM" : "Real liquidity"}</dt><dd className="num">{(() => {
                const raw = m.graduated ? (pair ? pair.xlmReserve : null) : m.realXlm;
                if (raw === null) return "couldn't read";
                const n = `${formatUnits(raw, 7, 2)} XLM`;
                return px > 0 ? <>{usd((Number(raw) / 1e7) * px)}<span className="block text-xs text-mut">{n}</span></> : n;
              })()}</dd></div>
              <div><dt className="text-mut">Trade fee</dt><dd className="num" data-testid="stl-trade-fee">{m.graduated
                ? <>{pct(m.poolLevyBps)} platform<span className="block text-xs text-mut">{m.onchainFee ? "on chain, any app" : "none (earlier pad)"} + Soroswap 0.3%</span></>
                : <>{pct(m.feeBps)}<span className="block text-xs text-mut">{pct(m.platformFeeBps)} platform + {pct(m.creatorFeeBps)} creator</span></>}</dd></div>
              <div><dt className="text-mut">Starting virtual XLM</dt><dd className="num">{formatUnits(m.virtualXlm, 7, 0)} XLM</dd></div>
              <div><dt className="text-mut">Supply</dt><dd className="num">{formatUnits(supply, 7, 0)}{m.burned > 0n && <span className="block text-xs text-mut">{formatUnits(m.burned, 7, 0)} burned</span>}</dd></div>
            </dl>
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-mut">
                <span>{m.graduated ? "Graduated: trading on Soroswap" : `Curve: ${formatUnits(m.realXlm, 7, 2)} of ${formatUnits(raise, 7, 0)} XLM raised`}</span>
                <span className="num" data-testid="stl-progress">{(progress / 100).toFixed(1)}%</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-acc" style={{ width: `${Math.min(100, progress / 100)}%` }} /></div>
            </div>
            {m.graduated ? (
              <div className="space-y-1 rounded-lg border border-up/20 bg-up/5 p-2.5 text-[11px]" data-testid="stl-lp-proof">
                <p>Pool: <a className="font-mono text-acc hover:underline" href={stellarExplorerUrl(cfg, "contract", m.pair)} target="_blank" rel="noreferrer">{shortStl(m.pair)} ↗</a> (Soroswap pair)</p>
                {lpLocked === null ? <p className="text-mut">LP lock: couldn&apos;t read the pair right now.</p>
                  : lpLocked ? <p className="text-up">LP locked forever: the pad holds {formatUnits(pair!.padLp, 7, 7)} of {formatUnits(pair!.lpSupply, 7, 7)} LP (the rest is Soroswap&apos;s permanent minimum), read from the pair just now. The pad has no function that can move it.</p>
                    : <p className="text-warn">LP check: the pad holds {formatUnits(pair!.padLp, 7, 2)} LP, the market recorded {formatUnits(m.lp, 7, 2)}.</p>}
              </div>
            ) : (
              <p className="text-[11px] text-mut">The buy that takes the last curve token moves the market into its Soroswap pool in the same transaction; the pool&apos;s LP stays in the pad forever.</p>
            )}
            <StellarFeeNote terms={m} appFeeBps={appBps} shareBps={shareBps} supplyCutBps={m.supplyCutBps} supplyCutState={m.supplyCutReleased ? "released" : "held"} className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]" />
            {view.error && <p className="text-[11px] text-mut">Couldn&apos;t refresh the market ({view.error}); showing the last read.</p>}
          </section>

          <StellarChart trades={trades} symbol={symbol} xlmUsd={px} creator={m.creator} />

          <section className="glass space-y-2 p-4" aria-labelledby="stl-trades">
            <h2 id="stl-trades" className="font-medium">Curve trades</h2>
            {!trades ? <p className="text-sm text-mut">Reading trades…</p> : trades.trades.length === 0 ? <p className="text-sm text-mut">{trades.error ? `Couldn't read trades (${trades.error}).` : "No curve trades yet."}</p> : (
              <div className="max-h-80 overflow-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left text-xs text-mut"><tr><th className="py-1">Side</th><th>XLM</th><th>{symbol}</th><th>Trader</th><th>Time</th></tr></thead>
                  <tbody>
                    {[...trades.trades].reverse().slice(0, 100).map((t) => (
                      <tr key={t.id} className="border-t border-line">
                        <td className={clsx("py-1", t.isBuy ? "text-up" : "text-down")}>{t.isBuy ? "Buy" : "Sell"}{t.graduated ? " · grad" : ""}</td>
                        <td>{formatUnits(BigInt(t.xlm), 7, 4)}</td>
                        <td>{formatUnits(BigInt(t.tokens), 7, 0)}</td>
                        <td>{t.trader === m.creator && <span className={clsx("mr-1 rounded px-1 text-[10px] font-bold", t.isBuy ? "bg-warn/15 text-warn" : "bg-down/15 text-down")}>DEV</span>}<a className="font-mono text-xs text-acc hover:underline" href={stellarExplorerUrl(cfg, "tx", t.tx)} target="_blank" rel="noreferrer">{shortStl(t.trader)}</a></td>
                        <td className="text-xs text-mut">{when(t.ts)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {trades && !trades.complete && trades.trades.length > 0 && <p className="text-[11px] text-mut">History is partial: the index started after this token launched or lost a range the RPC no longer keeps.</p>}
            {trades?.syncError && <p className="text-[11px] text-mut">Couldn&apos;t refresh the index just now ({trades.syncError}); showing what is stored.</p>}
            {m.graduated && <p className="text-[11px] text-mut">Trades after graduation happen on the Soroswap pair: see the pool on the explorer.</p>}
          </section>

          <StellarHolders cfg={cfg} token={token} tick={tick} />
        </div>

        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="stl-trade">
            <h2 id="stl-trade" className="label">Trade · {m.graduated ? "Soroswap" : "bonding curve"} · {cfg.label}</h2>
            {w.address ? <StellarAccountBar cfg={cfg} w={w} acct={acct} /> : null}
            {pad?.error && !padCfg && <p className="text-[11px] text-warn">Couldn&apos;t read the pad&apos;s settings ({pad.error}); trading waits for them.</p>}
            <TradeBox cfg={cfg} view={v} w={w} xlmBal={acct?.account?.spendable ?? null} tokBal={tokBal} symbol={symbol} busyRef={busyRef} onDone={onDone} appBps={appBps} />
          </section>
          {!m.graduated && w.address && appBps !== undefined && <BulkBuyBox cfg={cfg} view={v} w={w} xlmBal={acct?.account?.spendable ?? null} busyRef={busyRef} onDone={onDone} appBps={appBps} />}
          <FeesBox cfg={cfg} view={v} w={w} busyRef={busyRef} onDone={onDone} shareBps={shareBps} />
          <section className="glass space-y-1 p-4 text-xs text-mut">
            <p>Creator <a className="font-mono text-acc hover:underline" href={stellarExplorerUrl(cfg, "account", m.creator)} target="_blank" rel="noreferrer">{shortStl(m.creator)}</a> · launch #{m.id} · {m.trades} trades · {formatUnits(m.volumeXlm, 7, 0)} XLM volume</p>
            <p><a className="text-acc hover:underline" href={stellarExplorerUrl(cfg, "contract", token)} target="_blank" rel="noreferrer">Token on explorer ↗</a> · <a className="text-acc hover:underline" href={stellarExplorerUrl(cfg, "contract", cfg.padId)} target="_blank" rel="noreferrer">Pad ↗</a></p>
          </section>
        </div>
      </div>
    </div>
  );
}

interface Executed { hash: string; text: string; matches: boolean }

function TradeBox({ cfg, view, w, xlmBal, tokBal, symbol, busyRef, onDone, appBps }: {
  cfg: StellarConfig; view: StlMarketView; w: StellarWalletState; xlmBal: bigint | null; tokBal: bigint | null; symbol: string;
  busyRef: React.MutableRefObject<boolean>; onDone: () => void;
  /** The app-fee argument: a number on atomic-app-fee pads, null on earlier pads, undefined = not read yet. */
  appBps: number | null | undefined;
}) {
  const atomic = typeof appBps === "number";
  const appArg = atomic ? appBps : null;
  const rpc = rpcFor(cfg);
  const token = view.market.token;
  const graduated = view.market.graduated;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Executed | null>(null);
  const [qtick, setQtick] = useState(0);
  const raw = parseUnits(amt, 7);
  const key = `${side}:${raw ?? ""}:${graduated}:${qtick}:${appBps}`;
  const [quote, setQuote] = useState<{ key: string; buy?: BuyQuote; sell?: SellQuote; swapOut?: bigint; pool?: PoolSellQuote; poolBuy?: PoolBuyQuote; error?: string } | null>(null);
  useEffect(() => { setDone(null); setError(""); }, [w.address]);

  // On-chain-fee tokens: the token levies the platform rate on every Soroswap trade (any app). A buy
  // through the router delivers the router's amount minus the levy; a sell goes through the pad's
  // `sell_pool`, which takes the levy OUT of the amount so 100% of a balance can be sold. Earlier
  // pads' tokens carry no levy and sell through the router. Soroswap is not the pad's curve, so the
  // app's 0.3% fee is added on top after graduation (sell_pool included: it trades the same pool).
  const levyBps = view.market.poolLevyBps;
  // Atomic-app-fee pads: a graduated buy goes through the pad's `buy_pool` too, and every call
  // carries the app fee (taken in the same transaction). Nothing is sent after the trade.
  const poolSellViaPad = graduated && (view.market.onchainFee || atomic) && side === "sell";
  const poolBuyViaPad = graduated && atomic && side === "buy";
  const path = side === "buy" ? [cfg.xlmSac, token] : [token, cfg.xlmSac];
  const feeTo = graduated && !atomic ? stellarFeeRecipient(view.market.treasury) : null;
  const buySplit = graduated && side === "buy" && raw !== null && raw > 0n ? soroswapBuySplit(raw, feeTo) : null;
  // The chain's own quote (300 ms debounce): the pad's before graduation, the router's (or the
  // pad's sell_pool) after.
  useEffect(() => {
    if (raw === null || raw === 0n || appBps === undefined) { setQuote(null); return; }
    let live = true;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const q = poolBuyViaPad
            ? { poolBuy: await quoteBuyPoolOnChain(rpc, cfg, token, raw, appArg!) }
            : poolSellViaPad
            ? await quoteSellPoolOnChain(rpc, cfg, token, raw, appArg).then((pool) => ({ swapOut: pool.xlmOut, pool }))
            : graduated
            ? { swapOut: (await routerAmountsOut(rpc, cfg, buySplit ? buySplit.net : raw, path)).at(-1) ?? 0n }
            : side === "buy" ? { buy: await quoteBuyOnChain(rpc, cfg, token, raw, appArg) } : { sell: await quoteSellOnChain(rpc, cfg, token, raw, appArg) };
          if (live) setQuote({ key, ...q });
        } catch (e) {
          if (live) setQuote({ key, error: explain(e, cfg, graduated ? "swap" : "trade") });
        }
      })();
    }, 300);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, view]);

  const cur = quote && quote.key === key ? quote : null;
  // graduated buy: what arrives is the router's amount minus the token's levy (buy_pool: its own
  // `received`, the levy and the app fee already out)
  const out = poolBuyViaPad ? cur?.poolBuy?.received
    : graduated
    ? (side === "buy" && cur?.swapOut !== undefined ? poolBuyReceived(cur.swapOut, levyBps) : cur?.swapOut)
    : side === "buy" ? cur?.buy?.tokensOut : cur?.sell?.xlmOut;
  const minOut = !poolBuyViaPad && graduated && side === "buy" && cur?.swapOut !== undefined
    ? poolBuyReceived(withSlippage(cur.swapOut, slip), levyBps)
    : out !== undefined ? withSlippage(out, slip) : undefined;
  /** The platform fee of this quote after graduation, in tokens (0 on earlier pads' tokens). */
  const poolFee = poolBuyViaPad ? cur?.poolBuy?.levy ?? null
    : !graduated || cur?.swapOut === undefined ? null : side === "buy" ? cur.swapOut - (out ?? cur.swapOut) : cur.pool?.levy ?? 0n;
  // A sell's app fee comes off the XLM it returns (the trade's own minimum stays the gross number).
  const sellFee = graduated && !atomic && side === "sell" && out !== undefined ? soroswapSellFee(out, feeTo) : null;
  /** Atomic pads: the app fee inside this very call, from the pad's own quote. */
  const atomicFee = !atomic ? null : poolBuyViaPad ? cur?.poolBuy?.appFee : poolSellViaPad ? cur?.pool?.appFee : side === "buy" ? cur?.buy?.appFee : cur?.sell?.appFee;
  const appFeeShown = atomic ? atomicFee ?? 0n : side === "buy" ? buySplit?.fee ?? 0n : sellFee?.fee ?? 0n;
  const shownOut = sellFee && out !== undefined ? sellFee.receive : out;
  const shownMin = sellFee && minOut !== undefined ? soroswapSellFee(minOut, feeTo).receive : minOut;
  const held = side === "buy" ? xlmBal : tokBal;
  const room = held === null ? null : side === "buy" ? (held > FEE_RESERVE ? held - FEE_RESERVE : 0n) : held;
  const short = room !== null && raw !== null && raw > room;
  const outUnit = side === "buy" ? symbol : "XLM";

  const setPortion = (p: number) => {
    if (room === null) return;
    setAmt(formatUnits((room * BigInt(p)) / 100n, 7).replace(/,/g, ""));
  };
  // Offer a little over what completes the curve: the pad pulls it all and refunds the unused
  // part, so a buy landing first cannot make this one fail for lack of XLM.
  const buyTheRest = async () => {
    try {
      const need = await xlmToGraduateOnChain(rpc, cfg, token, appArg);
      setSide("buy");
      setAmt(formatUnits(need + need / 100n + 1n, 7).replace(/,/g, ""));
    } catch (e) {
      setError(explain(e, cfg, "trade"));
    }
  };

  async function submit() {
    if (busyRef.current || raw === null || raw === 0n || !cur || cur.error || minOut === undefined || minOut <= 0n || appBps === undefined) return;
    busyRef.current = true;
    setBusy("Simulating…");
    setError("");
    setDone(null);
    try {
      const signer = w.capture();
      // The app fee's recipient after graduation: the market's treasury, read live (unreadable = no fee).
      let liveFeeTo: string | null = null;
      if (graduated && !atomic) {
        try { liveFeeTo = stellarFeeRecipient((await readMarket(rpc, cfg, token))?.market.treasury); } catch { liveFeeTo = null; }
      }
      const split = graduated && side === "buy" ? soroswapBuySplit(raw, liveFeeTo) : { fee: 0n, net: raw };
      // A fresh quote at click time: min out comes from it, never from the typed amount alone.
      let quoted: bigint;
      let prepared;
      if (poolBuyViaPad) {
        // atomic: the pad takes the app fee, pays the pool, and the pool sends the tokens straight
        // to the buyer (the token's levy applies as on every route); the minimum is on what arrives
        const q = await quoteBuyPoolOnChain(rpc, cfg, token, raw, appArg!);
        quoted = q.received;
        prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "buy_pool", buyArgs(signer.address, token, raw, withSlippage(q.received, slip), appArg));
      } else if (poolSellViaPad) {
        // 100%-capable sell: the pad sends `sold` into the pool and the levy to the platform
        const q = await quoteSellPoolOnChain(rpc, cfg, token, raw, appArg);
        quoted = q.xlmOut;
        prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "sell_pool", sellArgs(signer.address, token, raw, withSlippage(q.xlmOut, slip), appArg));
      } else if (graduated) {
        // the router's min-out bounds ITS amount; the token's levy (if any) comes out after it. A
        // buy swaps the amount net of the app fee, and its minimum is the router's quote of THAT.
        const routerOut = (await routerAmountsOut(rpc, cfg, split.net, path)).at(-1) ?? 0n;
        quoted = side === "buy" ? poolBuyReceived(routerOut, levyBps) : routerOut;
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
        prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.soroswapRouter, "swap_exact_tokens_for_tokens", swapArgs(split.net, withSlippage(routerOut, slip), path, signer.address, deadline));
      } else if (side === "buy") {
        const q = await quoteBuyOnChain(rpc, cfg, token, raw, appArg);
        quoted = q.tokensOut;
        prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "buy", buyArgs(signer.address, token, raw, withSlippage(q.tokensOut, slip), appArg));
      } else {
        const q = await quoteSellOnChain(rpc, cfg, token, raw, appArg);
        quoted = q.xlmOut;
        prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "sell", sellArgs(signer.address, token, raw, withSlippage(q.xlmOut, slip), appArg));
      }
      if (side === "buy" && xlmBal !== null && raw + prepared.fee > xlmBal) throw new Error(`Not enough XLM for ${formatUnits(raw, 7, 4)} XLM plus the ${formatUnits(prepared.fee, 7, 4)} XLM network fee.`);
      setBusy("Confirm in your wallet…");
      const signed = await walletSign(signer, cfg, prepared);
      setBusy("Sending…");
      const ex = await submitSigned(rpc, cfg, signed, prepared.hash);
      const rv = ex.returnValue;
      let text: string;
      let got: bigint;
      if (poolBuyViaPad) {
        got = BigInt(rv as bigint);
        const ev = ex.padEvents.find((e) => e.kind === "pool_bought") as { tokensOut?: bigint } | undefined;
        text = `Bought ${formatUnits(got, 7, 4)} ${symbol} for ${formatUnits(raw, 7, 4)} XLM on Soroswap${ev?.tokensOut !== undefined && levyBps > 0n ? ` (after the ${pct(levyBps)} on-chain platform fee of ${formatUnits(ev.tokensOut - got, 7, 4)} ${symbol})` : ""}`;
      } else if (poolSellViaPad) {
        got = BigInt(rv as bigint);
        const ev = ex.padEvents.find((e) => e.kind === "pool_sold") as { levy?: bigint } | undefined;
        text = `Sold ${formatUnits(raw, 7, 4)} ${symbol} for ${formatUnits(got, 7, 4)} XLM on Soroswap${ev?.levy !== undefined ? ` (${formatUnits(ev.levy, 7, 4)} ${symbol} of it was the on-chain platform fee)` : " (the on-chain platform fee came out of the amount)"}`;
      } else if (graduated) {
        const amounts = (rv as bigint[] | undefined) ?? [];
        const routed = BigInt(amounts.at(-1) ?? 0n);
        got = side === "buy" ? poolBuyReceived(routed, levyBps) : routed;
        text = side === "buy"
          ? `Swapped ${formatUnits(raw, 7, 4)} XLM for ${formatUnits(got, 7, 4)} ${symbol} on Soroswap${levyBps > 0n ? ` (after the ${pct(levyBps)} on-chain platform fee of ${formatUnits(routed - got, 7, 4)} ${symbol})` : ""}`
          : `Swapped ${formatUnits(raw, 7, 4)} ${symbol} for ${formatUnits(got, 7, 4)} XLM on Soroswap`;
      } else if (side === "buy") {
        const [tokensOut, spent] = (rv as [bigint, bigint]).map((x) => BigInt(x));
        got = tokensOut;
        const grad = ex.padEvents.some((e) => e.kind === "graduated");
        text = `Bought ${formatUnits(tokensOut, 7, 4)} ${symbol} for ${formatUnits(spent, 7, 4)} XLM${spent < raw ? ` (${formatUnits(raw - spent, 7, 4)} XLM refunded in the same transaction)` : ""}${grad ? ". The market graduated into Soroswap with the LP locked in the pad" : ""}`;
      } else {
        got = BigInt(rv as bigint);
        text = `Sold ${formatUnits(raw, 7, 4)} ${symbol} for ${formatUnits(got, 7, 4)} XLM`;
      }
      const matches = got === quoted;
      // Atomic pads: the app fee went out inside the trade (read from its own event).
      let feeText = "";
      if (atomic) {
        const fees = ex.padEvents.filter((e) => e.kind === "app_fee_taken") as { amount: bigint }[];
        const paid = fees.reduce((t, e) => t + e.amount, 0n);
        if (paid > 0n) feeText = ` App fee ${pct(appBps)}: ${formatUnits(paid, 7, 6)} XLM, in the same transaction.`;
      }
      // Earlier pads, after graduation: the trade is confirmed, only now does the app fee go out (a
      // failed trade never costs one).
      if (!atomic && graduated && liveFeeTo) {
        const fee = side === "buy" ? split.fee : soroswapSellFee(got, liveFeeTo).fee;
        try {
          const paid = await payStellarAppFee(cfg, signer, liveFeeTo, fee, setBusy);
          if (paid > 0n) feeText = ` App fee ${APP_SWAP_FEE_LABEL}: ${formatUnits(paid, 7, 6)} XLM.`;
        } catch (e) {
          setError(`The trade went through. ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      setDone({ hash: ex.hash, matches, text: `${text}. ${matches ? "Exactly the quote." : `Quote was ${formatUnits(quoted, 7, 4)} ${outUnit} (the price moved).`}${ex.feeCharged !== null ? ` Network fee ${formatUnits(ex.feeCharged, 7, 4)} XLM.` : ""}${feeText}` });
      setAmt("");
    } catch (e) {
      setError(explain(e, cfg, graduated ? "swap" : "trade"));
    } finally {
      busyRef.current = false;
      setBusy(null);
      setQtick((t) => t + 1);
      onDone();
    }
  }

  if (!w.address) return <StellarConnectList w={w} title="Connect a Stellar wallet to trade" onError={setError} />;
  const inUnit = side === "buy" ? "XLM" : symbol;
  // The one fee line. On the curve: the pad's platform + creator fee. After graduation: the
  // token's on-chain platform levy and Soroswap's pool fee. Plus this app's fee: the pad's
  // argument inside the call on atomic pads, else (graduated) the rate the split above charges
  // when the market's treasury reads.
  const mk = view.market;
  const appPart: FeePart[] = atomic ? [{ label: "App fee", bps: appBps, amount: `${formatUnits(appFeeShown, 7, 6)} XLM` }]
    : feeTo ? [{ label: "App fee", bps: APP_SWAP_FEE_BPS, amount: `${formatUnits(appFeeShown, 7, 6)} XLM` }] : [];
  const feeParts: FeePart[] | null = out === undefined ? null : !graduated ? [
    { label: "Creator fee", bps: Number(mk.creatorFeeBps) },
    { label: "Platform fee", bps: Number(mk.platformFeeBps) },
    ...appPart,
  ] : [
    ...(levyBps > 0n ? [{ label: "Platform fee", bps: Number(levyBps), amount: poolFee !== null ? `${formatUnits(poolFee, 7, 6)} ${symbol}` : undefined }] : []),
    { label: "Pool fee", bps: SOROSWAP_POOL_FEE_BPS },
    ...appPart,
  ];
  const details = [
    ...(!graduated && out !== undefined && (cur?.buy || cur?.sell) ? [{ label: "Pad fee", value: `${formatUnits(side === "buy" ? cur.buy!.fee : cur.sell!.fee, 7, 6)} XLM` }] : []),
    ...(feeTo && buySplit && out !== undefined ? [{ label: "Swapped on Soroswap", value: `${formatUnits(buySplit.net, 7, 6)} XLM` }] : []),
  ];
  return (
    <div className="space-y-2.5">
      <div className="flex rounded-xl border border-white/[0.06] bg-black/20 p-1">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" disabled={!!busy} onClick={() => { setSide(s); setAmt(""); setDone(null); }} aria-pressed={side === s} data-testid={`stl-side-${s}`}
            className={clsx("flex-1 rounded-lg py-1.5 text-sm font-bold capitalize transition disabled:opacity-60", side === s ? (s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut hover:text-fg")}>{s}</button>
        ))}
      </div>
      <label className="block">
        <span className="flex items-center justify-between">
          <span className="label">{side === "buy" ? "You pay (XLM)" : `You sell (${symbol})`}</span>
          <span className="text-[11px] text-mut">{held === null ? "balance -" : `${formatUnits(held, 7, 4)} ${inUnit}`}</span>
        </span>
        <input className="input mt-1" inputMode="decimal" autoComplete="off" maxLength={40} disabled={!!busy} value={amt} onChange={(e) => setAmt(e.target.value.trim())} placeholder="0.0" aria-invalid={amt !== "" && raw === null} name="stl-amount" />
      </label>
      <div className="grid grid-cols-4 gap-1">
        {[25, 50, 75, 100].map((p) => (
          <button key={p} type="button" onClick={() => setPortion(p)} disabled={held === null || !!busy} className="rounded-md border border-white/10 py-1 text-[11px] text-mut transition hover:text-fg disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
        ))}
      </div>
      {!graduated && side === "buy" && (
        <button type="button" disabled={!!busy} onClick={() => void buyTheRest()} className="w-full rounded-md border border-acc/30 py-1 text-[11px] text-acc transition hover:bg-acc/10 disabled:opacity-40" data-testid="stl-buy-rest">
          Buy the rest of the curve (graduates the market)
        </button>
      )}
      <TradeSummary
        receive={out === undefined ? null : `${formatUnits(shownOut ?? out, 7, 6)} ${outUnit}`}
        loading={raw !== null && raw > 0n && !cur}
        fees={feeParts}
        minReceived={shownMin === undefined ? null : `${formatUnits(shownMin, 7, 6)} ${outUnit}`}
        details={details}
        slippage={{ bps: slip, onChange: busy ? undefined : (b) => setSlip(clampSlip(b)), presets: SLIPPAGE }}
        via={graduated ? (poolBuyViaPad || poolSellViaPad ? "Soroswap pool, through the pad" : "Soroswap") : undefined}
        error={cur?.error ?? (raw === null && amt !== "" ? `Enter a ${inUnit} amount like 1 or 0.5.` : raw === 0n ? "Enter an amount above zero." : null)}
      >
        {!graduated && side === "buy" && cur?.buy?.graduates && <p className="text-[11px] text-acc" data-testid="stl-graduating">This buy completes the curve: it spends {formatUnits(cur.buy.xlmSpent, 7, 4)} XLM (the rest is refunded in the same transaction) and moves the market into Soroswap.</p>}
        {out === 0n && <p className="text-[11px] text-warn">That amount is too small to trade.</p>}
      </TradeSummary>
      {short && <p className="text-[11px] text-warn">{side === "buy" ? "Not enough XLM for that amount plus network fees." : `You hold less ${symbol} than that.`}</p>}
      <button type="button" onClick={submit} disabled={!!busy || raw === null || !cur || !!cur.error || minOut === undefined || minOut <= 0n || short || !!w.networkMismatch || appBps === undefined}
        className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")} data-testid="stl-submit">
        {busy && <StlSpinner />}
        {busy ?? (side === "buy" ? `Buy ${symbol}` : `Sell ${symbol}`)}
      </button>
      {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert" data-testid="stl-error">{error}</p>}
      {done && (
        <p className="rounded border border-up/30 bg-up/5 p-2 text-[11px] text-up" role="status" data-testid="stl-result" data-hash={done.hash} data-matches={String(done.matches)}>
          {done.text} <a className="underline" href={stellarExplorerUrl(cfg, "tx", done.hash)} target="_blank" rel="noreferrer">View ↗</a>
        </p>
      )}
    </div>
  );
}

/** Post-launch bulk buy: every follow-up is a `bundle_buy` of up to PER_CHUNK wallets. */
const bulkCapacity = (atomic: boolean) => ({ atLaunch: 0, perChunk: stellarBundleCapacity(atomic).perChunk });

function BulkBuyBox({ cfg, view, w, xlmBal, busyRef, onDone, appBps }: {
  cfg: StellarConfig; view: StlMarketView; w: StellarWalletState; xlmBal: bigint | null; busyRef: React.MutableRefObject<boolean>; onDone: () => void;
  /** A number on atomic-app-fee pads (each leg pays it inside its transaction), null on earlier pads. */
  appBps: number | null;
}) {
  const token = view.market.token;
  const atomic = appBps !== null;
  const BULK_CAPACITY = bulkCapacity(atomic);
  const [open, setOpen] = useState(false);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [slip, setSlip] = useState(100);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const [running, setRunning] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const onChange = useCallback((ws: BundleWallet[]) => { setWallets(ws); setProgress(null); setMsg(null); }, []);
  // Projection on the market as last read; each follow-up is re-quoted on live state anyway.
  const quote = useCallback((amounts: bigint[]) => quoteLegs(view.market, amounts, BigInt(appBps ?? 0)), [view.market, appBps]);
  const projection = useStellarProjection(wallets, quote, cfg.padId, "Projected on the current curve; each transaction is re-quoted right before you sign it.");
  const total = wallets.reduce((s, x) => s + x.amount, 0n);
  // A bulk buy is a bundle: the app's 0.3% on the legs. Atomic pads: every leg pays it out of its
  // own amount, inside its transaction. Earlier pads: the payer's own wallet exempt, paid after.
  const feeTo = atomic ? null : stellarFeeRecipient(view.market.treasury);
  const appFee = atomic ? atomicBuysAppFee(wallets.map((x) => x.amount), appBps) : feeTo ? appFeeOf(wallets.filter((x) => x.address !== w.address).reduce((a, x) => a + x.amount, 0n)) : 0n;
  /** Earlier pads add the fee on top; atomic pads take it out of the amounts. */
  const extraFee = atomic ? 0n : appFee;
  const plan = wallets.length ? planBundle(wallets.length, BULK_CAPACITY) : null;
  const short = xlmBal !== null && total + extraFee + FEE_RESERVE > xlmBal;
  const problem = !wallets.length ? "Add wallets and amounts." : projection?.error
    ?? (wallets.some((x) => x.secret) && !keysSaved ? "Download and save the burner keys first." : short ? "Not enough XLM for these amounts plus the app fee and network fees." : null);

  async function go() {
    if (busyRef.current || problem || !plan) return;
    busyRef.current = true;
    setRunning(true);
    setMsg(null);
    try {
      const signer = w.capture();
      const quoted = new Map<number, bigint>();
      const rows = initialProgress(plan);
      setProgress(rows);
      const res = await runStellarChunks({ cfg, signer, token, wallets, progress: rows, slipBps: slip, onUpdate: setProgress, quoted, appFeeBps: appBps });
      // Earlier pads: the app fee for the legs that went through, now that they are confirmed.
      const feeErr = atomic ? "" : await payStellarBundleFee(cfg, signer, token, filledLegs(res.progress, wallets));
      setMsg({ ok: res.ok && !feeErr, text: `${res.ok ? "Done. " : "Stopped at the first failed transaction; nothing after it was sent. "}${filledSummary(res.progress, quoted)}${feeErr ? ` ${feeErr}` : ""}` });
    } catch (e) {
      setMsg({ ok: false, text: explain(e, cfg, "trade") });
    } finally {
      busyRef.current = false;
      setRunning(false);
      onDone();
    }
  }

  return (
    <section className="glass space-y-3 p-4" aria-labelledby="stl-bulk">
      <button type="button" className="flex w-full items-center justify-between" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <h2 id="stl-bulk" className="font-medium">Bulk buy · up to 200 wallets</h2>
        <span className="text-xs text-mut">{open ? "Hide" : "Open"}</span>
      </button>
      {open && (
        <>
          <BundleWallets chainLabel={cfg.label} native="XLM" decimals={7} isAddress={isStellarRecipient} addressHint="G… or C…" caseSensitive
            generate={stellarBurner} secretLabel="secret key (S…)" capacity={BULK_CAPACITY} onChange={onChange}
            projection={projection} progress={progress} keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={running} fileStem={`stellar-${token.slice(0, 6)}`} />
          {wallets.length > 0 && (
            <TradeSummary
              receive={null}
              fees={[
                { label: "Creator fee", bps: Number(view.market.creatorFeeBps) },
                { label: "Platform fee", bps: Number(view.market.platformFeeBps) },
                ...(atomic ? [{ label: "App fee", bps: appBps, amount: `${formatUnits(appFee, 7, 6)} XLM` }]
                  : feeTo ? [{ label: "App fee", bps: APP_SWAP_FEE_BPS, amount: `${formatUnits(appFee, 7, 6)} XLM` }] : []),
              ]}
              details={[
                { label: "Buys", value: `${formatUnits(total, 7, 4)} XLM` },
                { label: "Total cost", value: `${formatUnits(total + extraFee, 7, 4)} XLM` },
              ]}
              slippage={{ bps: slip, onChange: running ? undefined : (b) => setSlip(clampSlip(b)), presets: SLIPPAGE }}
            />
          )}
          {problem && wallets.length > 0 && <p className="text-[11px] text-warn">{problem}</p>}
          <button type="button" className="btn btn-primary flex w-full items-center justify-center gap-2" disabled={running || !!problem || !!w.networkMismatch} onClick={go} data-testid="stl-bulk-go">
            {running && <StlSpinner />}
            {running ? "Confirm each transaction in your wallet…" : plan ? `Buy into ${wallets.length} wallets · ${formatUnits(total, 7, 4)} XLM · ${plan.chunks.length} transaction${plan.chunks.length === 1 ? "" : "s"}` : "Bulk buy"}
          </button>
          {plan && !running && <p className="text-[11px] text-mut">{describePlan(plan)}.</p>}
          {msg && <p className={clsx("text-[11px]", msg.ok ? "text-up" : "text-warn")} role="status">{msg.text}</p>}
        </>
      )}
    </section>
  );
}

function FeesBox({ cfg, view, w, busyRef, onDone, shareBps }: { cfg: StellarConfig; view: StlMarketView; w: StellarWalletState; busyRef: React.MutableRefObject<boolean>; onDone: () => void; shareBps: bigint | null }) {
  const m = view.market;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; hash?: string } | null>(null);
  const owed = m.creatorUnclaimed + m.treasuryUnclaimed;
  const claim = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMsg(null);
    try {
      const signer = w.capture();
      const rpc = rpcFor(cfg);
      const prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "claim_fees", claimArgs(m.token));
      const signed = await walletSign(signer, cfg, prepared);
      const ex = await submitSigned(rpc, cfg, signed, prepared.hash);
      const [c, t] = ((ex.returnValue as bigint[] | undefined) ?? [0n, 0n]).map((x) => BigInt(x));
      setMsg({ ok: true, hash: ex.hash, text: `Paid ${formatUnits(c, 7, 4)} XLM to the creator and ${formatUnits(t, 7, 4)} XLM to the treasury.` });
    } catch (e) {
      setMsg({ ok: false, text: explain(e, cfg, "claim") });
    } finally {
      busyRef.current = false;
      setBusy(false);
      onDone();
    }
  };
  return (
    <section className="glass space-y-2 p-4 text-sm" aria-labelledby="stl-fees">
      <h2 id="stl-fees" className="font-medium">Fees</h2>
      <p className="text-xs text-mut">{m.onchainFee
        ? <>Curve trades pay {pct(m.creatorFeeBps)} to the creator and {pct(m.platformFeeBps)} to the platform; after graduation the platform fee is charged on every pool trade. It can only be lowered.</>
        : <>The creator gets {pct(m.creatorShareBps)} of each trade fee on this market.</>} Anyone can trigger the claim; it always pays this market&apos;s creator and treasury. <LearnMore to="stellar" /></p>
      {shareBps !== null && <p className="text-xs" data-testid="stl-fees-share">{stellarShareLine(shareBps)}{shareBps > 0n && m.creatorUnclaimed > 0n ? ` Of the creator's ${formatUnits(m.creatorUnclaimed, 7, 4)} XLM unclaimed, ${formatUnits((m.creatorUnclaimed * shareBps) / 10_000n, 7, 4)} XLM would go to the platform at today's share.` : ""}</p>}
      <dl className="grid grid-cols-2 gap-2 text-xs">
        <div><dt className="text-mut">Creator, unclaimed</dt><dd className="num">{formatUnits(m.creatorUnclaimed, 7, 4)} XLM</dd></div>
        <div><dt className="text-mut">Creator, all time</dt><dd className="num">{formatUnits(m.creatorFees, 7, 4)} XLM</dd></div>
        <div><dt className="text-mut">Treasury, unclaimed</dt><dd className="num">{formatUnits(m.treasuryUnclaimed, 7, 4)} XLM</dd></div>
        <div><dt className="text-mut">Treasury, all time</dt><dd className="num">{formatUnits(m.treasuryFees, 7, 4)} XLM</dd></div>
      </dl>
      {w.address && (
        <button type="button" className="btn btn-primary w-full" disabled={busy || owed === 0n || !!w.networkMismatch} onClick={claim} data-testid="stl-claim">
          {busy ? <span className="inline-flex items-center gap-2"><StlSpinner /> Confirm in your wallet…</span> : owed === 0n ? "Nothing to claim" : `Claim ${formatUnits(owed, 7, 4)} XLM in fees`}
        </button>
      )}
      {msg && <p className={clsx("text-xs", msg.ok ? "text-up" : "text-danger")} role="status">{msg.text}{msg.hash && <> <a className="underline" href={stellarExplorerUrl(cfg, "tx", msg.hash)} target="_blank" rel="noreferrer">View ↗</a></>}</p>}
    </section>
  );
}
