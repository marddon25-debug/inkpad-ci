"use client";
// Buy / sell one tokenized stock from the connected wallet. Balances and the issuer's switches
// (paused, frozen) are read live from /api/stocks for the connected address; a trade the issuer
// would refuse is not offered, and every route is re-checked and simulated in lib/client/stockTrade
// before the wallet is asked to sign.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { useToast } from "@/components/Toast";
import { ISSUERS, PAY_ASSETS, STOCK_CHAINS, stockFeeWalletSol, type Stock } from "@/lib/stocks";
import type { StockState } from "@/lib/server/stocks";
import { quoteStock, executeStock, toRaw, fromRaw, SLIPPAGE_BPS, TradeError, type Side, type StockQuote } from "@/lib/client/stockTrade";
import { reportFee } from "@/lib/client/referral";

const ELIGIBLE_KEY = "unipad:stocks:eligible:v1";
/** Reference-rate and exact-quote refresh periods while the tab is visible. */
const REF_MS = 15_000;
const REQUOTE_MS = 8_000;
// Left in the native coin for gas when "Max" is used to buy with it.
const GAS_RESERVE: Record<Stock["chain"], bigint> = { robinhood: 300_000_000_000_000n, solana: 10_000_000n };

function readEligible(): boolean {
  try { return localStorage.getItem(ELIGIBLE_KEY) === "1"; } catch { return false; }
}

export function StockTrade({ stock, priceUsd }: { stock: Stock; priceUsd: number | null }) {
  const w = useWallets();
  // Loads the owner's live app-fee rate once per session; quotes read it (lib/appFee).
  const appFee = useAppFeeBps();
  const toast = useToast();
  const net = stock.chain === "robinhood" ? "evm" : "solana";
  const owner = w[net];
  const pays = PAY_ASSETS[stock.chain];
  const [side, setSide] = useState<Side>("buy");
  const [payIdx, setPayIdx] = useState(0);
  const pay = pays[payIdx];
  const [amount, setAmount] = useState("");
  const [eligible, setEligible] = useState(false);
  useEffect(() => setEligible(readEligible()), []);
  const [state, setState] = useState<StockState | null>(null);
  const [stateErr, setStateErr] = useState("");
  const [quote, setQuote] = useState<StockQuote | null>(null);
  const [qErr, setQErr] = useState("");
  const [quoting, setQuoting] = useState(false);
  const [stage, setStage] = useState("");
  const [lastTx, setLastTx] = useState("");

  const loadState = useCallback(async () => {
    if (!owner) { setState(null); return; }
    try {
      const r = await fetch(withBase(`/api/stocks?chain=${stock.chain}&address=${stock.address}&owner=${owner}`), { cache: "no-store" });
      const j = await r.json();
      if (!r.ok || !j.state) throw new Error(j.error || `HTTP ${r.status}`);
      setState(j.state); setStateErr("");
    } catch (e) {
      setStateErr((e as Error).message);
    }
  }, [owner, stock.chain, stock.address]);
  useEffect(() => { void loadState(); return visiblePoll(loadState, 30_000); }, [loadState]);

  const inDecimals = side === "buy" ? pay.decimals : stock.decimals;
  const outDecimals = side === "buy" ? stock.decimals : pay.decimals;
  const inSymbol = side === "buy" ? pay.symbol : stock.symbol;
  const outSymbol = side === "buy" ? stock.symbol : pay.symbol;
  const balRaw = state ? (side === "buy" ? state.pay[payIdx] : state.stock) : null;
  const raw = toRaw(amount, inDecimals);
  const over = raw != null && balRaw != null && raw > BigInt(balRaw);

  // A reference quote for this pair as soon as it is shown (warms the route API's connection and
  // the fee lookups too): typing then shows an instant estimate at that rate while the exact quote
  // for the typed amount comes back. Re-read every REF_MS while visible.
  const [ref, setRef] = useState<{ key: string; inRaw: bigint; outRaw: bigint } | null>(null);
  const pairKey = `${stock.address}|${side}|${payIdx}`;
  useEffect(() => {
    let dead = false;
    const unit = 10n ** BigInt(inDecimals);
    const refIn = side === "sell" ? unit : /usd/i.test(pay.symbol) ? unit * 10n : pay.symbol === "SOL" ? unit / 10n : unit / 100n;
    const read = () => quoteStock(stock, pay, side, refIn).then((q) => { if (!dead && q.amountOut > 0n) setRef({ key: pairKey, inRaw: q.amountIn, outRaw: q.amountOut }); }).catch(() => {});
    void read();
    const t = setInterval(() => { if (!document.hidden) void read(); }, REF_MS);
    return () => { dead = true; clearInterval(t); };
  }, [pairKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const instant = raw && ref && ref.key === pairKey ? (raw * ref.outRaw) / ref.inRaw : null;

  // The exact quote: a short debounce (keystrokes), a stale answer (inputs changed since) is
  // dropped, and it re-quotes itself every REQUOTE_MS while the tab is visible so it never ages.
  const seq = useRef(0);
  const [requote, setRequote] = useState(0);
  useEffect(() => {
    if (!raw) return;
    const t = setInterval(() => { if (!document.hidden) setRequote((n) => n + 1); }, REQUOTE_MS);
    return () => clearInterval(t);
  }, [raw?.toString(), pairKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const lastInput = useRef("");
  useEffect(() => {
    const inputKey = `${raw?.toString()}|${pairKey}`;
    const changed = lastInput.current !== inputKey;
    lastInput.current = inputKey;
    if (changed) { setQuote(null); setQErr(""); }
    if (!raw) return;
    const id = ++seq.current;
    if (changed) setQuoting(true);
    const t = setTimeout(() => {
      quoteStock(stock, pay, side, raw)
        .then((q) => { if (id === seq.current) { setQuote(q); setQErr(""); } })
        .catch((e) => { if (id === seq.current && changed) setQErr(e instanceof TradeError ? e.message : "No route right now."); })
        .finally(() => { if (id === seq.current) setQuoting(false); });
    }, changed ? 120 : 0);
    return () => clearTimeout(t);
  }, [raw?.toString(), side, payIdx, stock.address, requote]); // eslint-disable-line react-hooks/exhaustive-deps

  const blocked = state?.paused ? `${ISSUERS[stock.issuer].label} has paused ${stock.symbol}: no one can buy or sell it until the issuer unpauses.`
    : state?.frozen ? `The issuer has frozen ${stock.symbol} in your account. It can't be sold or moved from this wallet.` : "";

  const setMax = () => {
    if (balRaw == null) return;
    let v = BigInt(balRaw);
    if (side === "buy" && pay.native) v = v > GAS_RESERVE[stock.chain] ? v - GAS_RESERVE[stock.chain] : 0n;
    setAmount(v > 0n ? fromRaw(v, inDecimals, inDecimals) : "");
  };

  const busy = !!stage;
  const go = async () => {
    if (!quote) return;
    setLastTx("");
    try {
      const fresh = Date.now() - quote.at > 30_000 ? await quoteStock(stock, pay, side, quote.amountIn) : quote;
      setQuote(fresh);
      const tx = await executeStock(fresh, setStage);
      setLastTx(tx);
      // the referrer's 20% of the fee this trade paid (server reads it from the tx; EVM only)
      if (stock.chain === "robinhood" && owner) void reportFee({ trader: owner, chain: "robinhood", product: "stock", txHash: tx });
      toast({ kind: "ok", text: `${side === "buy" ? "Bought" : "Sold"} ${stock.symbol}.` });
      setAmount("");
      void loadState();
      setTimeout(loadState, 4000);
    } catch (e) {
      const m = e instanceof TradeError ? e.message : /reject|denied|cancel/i.test(String((e as Error)?.message)) ? "You declined in the wallet. Nothing was sent." : String((e as Error)?.message ?? e).slice(0, 180);
      setQErr(m);
    } finally {
      setStage("");
    }
  };

  const outShown = quote ? fromRaw(quote.amountOut, outDecimals, 6) : "";
  const usdIn = useMemo(() => {
    if (!raw || !priceUsd) return null;
    return side === "sell" ? (Number(raw) / 10 ** stock.decimals) * priceUsd : null;
  }, [raw, priceUsd, side, stock.decimals]);
  const explorerTx = lastTx ? (stock.chain === "robinhood" ? `${STOCK_CHAINS.robinhood.explorer}/tx/${lastTx}` : `${STOCK_CHAINS.solana.explorer}/tx/${lastTx}`) : "";

  return (
    <div className="glass p-4">
      <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl bg-white/[0.03] p-1" role="tablist" aria-label="Side">
        {(["buy", "sell"] as Side[]).map((s) => (
          <button key={s} type="button" role="tab" aria-selected={side === s} onClick={() => { setSide(s); setAmount(""); }}
            className={clsx("rounded-lg py-1.5 text-[13px] font-semibold capitalize transition",
              side === s ? (s === "buy" ? "bg-emerald-500/20 text-emerald-300" : "bg-rose-500/20 text-rose-300") : "text-mut hover:text-white")}>
            {s}
          </button>
        ))}
      </div>

      <label className="mb-1 flex items-center justify-between text-[11px] text-mut">
        <span>{side === "buy" ? "Pay with" : "Sell"}</span>
        {owner && (
          <button type="button" onClick={setMax} className="hover:text-white" disabled={balRaw == null}>
            Balance: {balRaw == null ? (stateErr ? "unread" : "…") : fromRaw(balRaw, inDecimals, 6)} {inSymbol}
          </button>
        )}
      </label>
      <div className="flex gap-2">
        <input value={amount} onChange={(e) => setAmount(e.target.value.replace(",", "."))} inputMode="decimal" placeholder="0.0"
          aria-label={`Amount of ${inSymbol}`} className="input min-w-0 flex-1 font-mono" />
        {side === "buy" ? (
          <select value={payIdx} onChange={(e) => setPayIdx(Number(e.target.value))} aria-label="Pay asset" className="input !w-auto">
            {pays.map((p, i) => <option key={p.symbol} value={i}>{p.symbol}</option>)}
          </select>
        ) : (
          <span className="input !w-auto font-semibold">{stock.symbol}</span>
        )}
      </div>
      {side === "sell" && (
        <div className="mt-2 flex items-center gap-2 text-[11px] text-mut">
          Receive
          <select value={payIdx} onChange={(e) => setPayIdx(Number(e.target.value))} aria-label="Receive asset" className="input !w-auto !py-1 text-xs">
            {pays.map((p, i) => <option key={p.symbol} value={i}>{p.symbol}</option>)}
          </select>
          {usdIn != null && <span className="ml-auto">≈ ${usdIn.toFixed(2)}</span>}
        </div>
      )}

      <div className="mt-3 rounded-xl bg-white/[0.03] p-3 text-[12px]">
        <div className="flex justify-between"><span className="text-mut">You get (est.)</span><span className="font-mono text-white">{quote ? `${outShown} ${outSymbol}` : instant != null && !qErr ? <span className="text-white/70">≈ {fromRaw(instant, outDecimals, 6)} {outSymbol}</span> : quoting ? "…" : "-"}</span></div>
        {quote && (
          <>
            <div className="mt-1 flex justify-between"><span className="text-mut">At least</span><span className="font-mono text-white/80">{fromRaw(quote.minOut, outDecimals, 6)} {outSymbol}</span></div>
            <div className="mt-1 flex justify-between">
              <span className="text-mut">UniPad fee{quote.fee ? ` (${quote.fee.bps / 100}%)` : ""}</span>
              <span className="font-mono text-white/80">{quote.fee ? `${quote.fee.approx ? "≈ " : ""}${fromRaw(quote.fee.amount, quote.fee.decimals, 6)} ${quote.fee.symbol}` : "none"}</span>
            </div>
            <div className="mt-1 flex justify-between"><span className="text-mut">Route</span><span className="text-white/80">{quote.via} · {SLIPPAGE_BPS / 100}% max slippage</span></div>
            {quote.impactPct != null && quote.impactPct > 1 && (
              <div className={clsx("mt-1 flex justify-between", quote.impactPct > 5 ? "text-rose-400" : "text-warn")}><span>Price impact</span><span className="font-mono">{quote.impactPct.toFixed(2)}%</span></div>
            )}
          </>
        )}
      </div>

      {blocked && <p className="mt-3 text-[12px] text-rose-400">{blocked}</p>}
      {owner && (stateErr || (state && state.paused == null)) && !blocked && (
        <p className="mt-3 text-[12px] text-warn">Couldn&apos;t read the issuer&apos;s pause switch or your balance just now. Trading waits until it can (retrying).</p>
      )}
      {qErr && <p className="mt-3 text-[12px] text-warn">{qErr}</p>}
      {over && <p className="mt-3 text-[12px] text-warn">That is more than your balance.</p>}

      <label className="mt-3 flex cursor-pointer items-start gap-2 text-[11px] leading-snug text-mut">
        <input type="checkbox" className="mt-0.5" checked={eligible} onChange={(e) => {
          setEligible(e.target.checked);
          try { localStorage.setItem(ELIGIBLE_KEY, e.target.checked ? "1" : "0"); } catch { /* not remembered */ }
        }} />
        <span>I am not a US person and not in a country where {ISSUERS[stock.issuer].label} are restricted. {ISSUERS[stock.issuer].terms}</span>
      </label>

      {!owner ? (
        <button type="button" className="btn-primary mt-3 w-full" onClick={() => w.connect(net)}>
          Connect {stock.chain === "robinhood" ? "an EVM" : "a Solana"} wallet
        </button>
      ) : (
        <button type="button" className={clsx("mt-3 w-full", side === "buy" ? "btn-primary" : "btn-danger")}
          disabled={busy || !quote || !eligible || !!blocked || over || state?.paused !== false}
          onClick={go}>
          {busy ? stage : !eligible ? "Confirm eligibility to trade" : `${side === "buy" ? "Buy" : "Sell"} ${stock.symbol}`}
        </button>
      )}
      {lastTx && (
        <p className="mt-2 text-[11px] text-emerald-400">
          Done. <a href={explorerTx} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">View transaction</a>
        </p>
      )}
      <p className="mt-3 text-[10px] leading-relaxed text-mut">
        Signed in your wallet and routed by {STOCK_CHAINS[stock.chain].route}. {stock.chain === "solana" && !stockFeeWalletSol()
          ? "UniPad takes no fee on Solana stock trades."
          : `UniPad's ${appFee.label} fee is paid in ${PAY_ASSETS[stock.chain].map((p) => p.symbol).join(" or ")} in the same transaction, never in the stock.`}{" "}
        UniPad never holds your tokens.
      </p>
    </div>
  );
}
