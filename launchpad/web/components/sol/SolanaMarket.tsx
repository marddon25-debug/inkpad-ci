"use client";
// The market page of an UniPad Solana token (/token/<mint>?chain=solana-devnet). Everything is
// read from the chain in the browser: the Market account (price, curve progress, rules, fees),
// the Token-2022 mint (supply, on-mint metadata) and recent trades from the program's events.
// Quotes are the program's own QuoteBuy / QuoteSell, simulated, so the anti-snipe premium,
// allowlist and max buy for the connected wallet are exactly what a buy would meet. The last
// good read stays on screen when a refresh fails, and every trade reports what executed (the
// instruction's return data), not what was quoted. Loaded dynamically (ssr:false).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { address as toAddress, type Address } from "@solana/kit";
import { solanaExplorerUrl, solanaLive, type SolanaConfig } from "@/lib/chains";
import {
  ALLOWLIST_GATE, ALLOWLIST_EXEMPT, SYSTEM_PROGRAM, TOTAL_SUPPLY, UNLIMITED, buildBuy, buildSell, buyBounds, claimFeesIx, curveProgressBps, decodeBuyQuote,
  decodeSellQuote, eventsFromLogs, explainSolError, formatUnits, graduationRaise, hasRules, isSolAddress, linearDecay, parseUnits,
  priceSolPerToken, quoteBuyOnChain, quoteSellOnChain, readMarketView, readTokenBalance, withSlippage,
  type BuyQuote, type MarketView, type SellQuote, type TradeEvent,
} from "@/lib/sol/padSol";
import { prepareTx, signAndSendAll, useSolanaWallet } from "@/lib/sol/wallet";
import { resolveSolTokenUri } from "@/lib/sol/meta";
import { useNativeUsd, usd } from "@/components/dev/devUi";
import { fmtPrice } from "@/lib/format";
import { SolAccountBar, SolConnectList, SolSpinner, rpcFor, shortSol, useSolBalance } from "./SolWallet";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { quoteSolBuy, quoteSolSell } from "@/lib/sol/curveQuote";
import { SolanaCreatorFees } from "@/components/fees/SolanaCreatorFees";

const SLIPPAGE = [50, 100, 200, 500];
/** SOL kept back on a buy for the network fee and, on a first buy, the token account's rent. */
const BUY_RESERVE = 2_100_000n;
const pct = (bps: bigint | number) => `${(Number(bps) / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
const when = (ts: bigint) => new Date(Number(ts) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

interface Executed { side: "buy" | "sell"; signature: string; text: string }

export function SolanaMarket({ cfg, mint: mintText }: { cfg: SolanaConfig; mint: string }) {
  if (!solanaLive(cfg)) {
    return (
      <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm text-mut" role="status">
        <p className="font-medium text-fg">{cfg.label} is being deployed.</p>
        <p>The UniPad Solana program is not live on {cfg.network} yet, so there is no market to show. Token pages open here as soon as it is.</p>
      </div>
    );
  }
  if (!isSolAddress(mintText)) return <div className="glass mx-auto max-w-xl p-5 text-sm text-warn">That is not a Solana token address.</div>;
  return <Market cfg={cfg} mint={toAddress(mintText)} />;
}

function Market({ cfg, mint }: { cfg: SolanaConfig; mint: Address }) {
  const programId = cfg.programId as Address;
  const rpc = rpcFor(cfg);
  const w = useSolanaWallet(cfg.walletChain);
  const [tick, setTick] = useState(0);
  const solBal = useSolBalance(cfg, w.address, tick);
  const price = useNativeUsd("SOL");
  const px = price?.usd ?? 0;
  const busyRef = useRef(false);

  // Market + mint (+ allowlist while its window is open): every 15 s and after each trade. A
  // failed refresh keeps the last good read and says so.
  const [view, setView] = useState<{ value?: MarketView | null; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      if (busyRef.current) return;
      readMarketView(rpc, programId, mint).then(
        (value) => { if (live && !busyRef.current) setView({ value }); },
        (e) => { if (live) setView((p) => ({ value: p?.value, error: explainSolError(e) })); },
      );
    };
    read();
    const t = visibleInterval(read, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [rpc, programId, mint, tick]);
  const v = view?.value ?? null;
  const m = v?.market ?? null;
  const meta = v?.mint?.metadata ?? null;
  const symbol = meta?.symbol || "TOKEN";

  const [art, setArt] = useState<{ image: string; description: string } | null>(null);
  useEffect(() => {
    if (!meta?.uri) return;
    let live = true;
    resolveSolTokenUri(meta.uri).then((r) => { if (live) setArt(r); });
    return () => { live = false; };
  }, [meta?.uri]);

  const [tokBal, setTokBal] = useState<bigint | null>(null);
  useEffect(() => {
    if (!w.address) { setTokBal(null); return; }
    let live = true;
    readTokenBalance(rpc, w.address, mint).then((b) => { if (live) setTokBal(b); }, () => { if (live) setTokBal(null); });
    return () => { live = false; };
  }, [rpc, w.address, mint, tick]);

  // Recent trades, from the program's Trade events (newest first).
  const [trades, setTrades] = useState<{ list: (TradeEvent & { sig: string })[]; error?: string } | null>(null);
  useEffect(() => {
    if (!v) return;
    let live = true;
    void (async () => {
      try {
        const sigs = await rpc.call<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [v.addresses.market, { limit: 12, commitment: "confirmed" }]);
        const list: (TradeEvent & { sig: string })[] = [];
        for (const s of sigs.filter((x) => !x.err)) {
          const t = await rpc.getTransaction(s.signature).catch(() => null);
          for (const e of eventsFromLogs(t?.logs, programId)) if (e.name === "Trade" && e.market === v.addresses.market) list.push({ ...e, sig: s.signature });
        }
        if (live) setTrades({ list });
      } catch (e) {
        if (live) setTrades((p) => ({ list: p?.list ?? [], error: explainSolError(e) }));
      }
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, programId, v?.addresses.market, tick]);

  if (!view) return <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Reading the market from {cfg.label}…</div>;
  if (!v) {
    return (
      <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm" role="status">
        <p className="text-warn">{view.error ?? `No UniPad market for this token on ${cfg.label}.`}</p>
        <p className="text-mut font-mono text-xs break-all">{mint}</p>
      </div>
    );
  }
  const mk = m!;
  const priceSol = priceSolPerToken(mk);
  const supply = TOTAL_SUPPLY - mk.burned;
  const mcapSol = priceSol * (Number(supply) / 1e6);
  const progress = curveProgressBps(mk);
  const raise = graduationRaise(mk.virtualSol, mk.curveSupply, mk.virtualToken);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const premiumNow = hasRules(mk) ? linearDecay(mk.antiSnipeBps, now > mk.startTs ? now - mk.startTs : 0n, mk.antiSnipeDurationS) : 0n;
  const isCreator = !!w.address && w.address === mk.creator;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <Link href="/dev" className="text-xs text-mut hover:text-fg">← Pro launch</Link>
      <header className="glass flex flex-wrap items-center gap-4 p-4">
        <TokenAvatar src={art?.image} symbol={symbol} address={mint} size={64} square />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{meta?.name ?? "Unnamed token"} <span className="text-base text-mut">${symbol}</span></h1>
          <p className="truncate font-mono text-xs text-mut">{mint}</p>
          {art?.description && <p className="mt-1 line-clamp-2 text-sm text-mut">{art.description}</p>}
        </div>
        <span className="chip border-acc/40 bg-acc/10 text-acc"><ChainLogo bare chainKey={cfg.key} label={cfg.label} size={12} /> {cfg.label}</span>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="sm-stats">
            <h2 id="sm-stats" className="font-medium">Market</h2>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              <div><dt className="text-mut">Price</dt><dd className="num">{fmtPrice(priceSol)} SOL{px > 0 && <span className="block text-xs text-mut">${fmtPrice(priceSol * px)}</span>}</dd></div>
              <div><dt className="text-mut">Market cap</dt><dd className="num">{mcapSol.toLocaleString("en-US", { maximumFractionDigits: 1 })} SOL{px > 0 && <span className="block text-xs text-mut">{usd(mcapSol * px)}</span>}</dd></div>
              <div><dt className="text-mut">{mk.graduated ? "Pool SOL" : "Real liquidity"}</dt><dd className="num">{formatUnits(mk.realSol, 9, 3)} SOL{px > 0 && <span className="block text-xs text-mut">{usd((Number(mk.realSol) / 1e9) * px)}</span>}</dd></div>
              <div><dt className="text-mut">Trade fee</dt><dd className="num">{pct(mk.feeBps)}</dd></div>
              <div><dt className="text-mut">Starting virtual SOL</dt><dd className="num">{formatUnits(mk.virtualSol, 9, 2)} SOL</dd></div>
              <div><dt className="text-mut">Supply</dt><dd className="num">{formatUnits(supply, 6, 0)}{mk.burned > 0n && <span className="block text-xs text-mut">{formatUnits(mk.burned, 6, 0)} burned</span>}</dd></div>
            </dl>
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-mut">
                <span>{mk.graduated ? "Graduated: the market is its locked pool" : `Curve: ${formatUnits(mk.realSol, 9, 3)} of ${formatUnits(raise, 9, 2)} SOL raised`}</span>
                <span className="num">{(progress / 100).toFixed(1)}%</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-acc" style={{ width: `${Math.min(100, progress / 100)}%` }} /></div>
              <p className="text-[11px] text-mut">{mk.graduated ? "The pool's liquidity has no withdrawal path: it is locked forever by the program." : "The buy that takes the last curve token graduates the market into its built-in pool, whose liquidity is locked forever."}</p>
            </div>
            {view.error && <p className="text-[11px] text-mut">Couldn&apos;t refresh the market ({view.error}); showing the last read.</p>}
          </section>

          {hasRules(mk) && (
            <section className="glass space-y-1.5 p-4 text-sm" aria-labelledby="sm-rules">
              <h2 id="sm-rules" className="font-medium">Launch rules</h2>
              {mk.antiSnipeBps > 0n && <p className="text-mut">Anti-snipe premium: {pct(mk.antiSnipeBps)} at launch, falling to 0 by {when(mk.startTs + mk.antiSnipeDurationS)}{premiumNow > 0n ? ` (about ${pct(premiumNow)} now)` : " (over)"}. Paid in SOL to the treasury, never in the token; the creator{mk.allowlistMode & ALLOWLIST_EXEMPT ? " and the allowlisted wallets are" : " is"} exempt.</p>}
              {mk.allowlistUntil > 0n && <p className="text-mut">Allowlist ({mk.allowlistLen.toString()} wallets): {mk.allowlistMode & ALLOWLIST_GATE ? <>only they{mk.allowlistMode & ALLOWLIST_EXEMPT ? " may buy and they skip the anti-snipe premium" : " may buy"} until {when(mk.allowlistUntil)}{now >= mk.allowlistUntil ? " (over: anyone can buy)" : ""}</> : <>skip the anti-snipe premium until {when(mk.allowlistUntil)}; anyone may buy{now >= mk.allowlistUntil ? " (window over)" : ""}</>}.</p>}
              {mk.maxBuyUntil > 0n && <p className="text-mut">Max buy: {pct(mk.maxBuyBps)} of supply per transaction until {when(mk.maxBuyUntil)}{now >= mk.maxBuyUntil ? " (over)" : ""}.</p>}
              <p className="text-[11px] text-mut">Sells are never taxed or blocked.</p>
            </section>
          )}

          <section className="glass space-y-2 p-4" aria-labelledby="sm-trades">
            <h2 id="sm-trades" className="font-medium">Recent trades</h2>
            {!trades ? <p className="text-sm text-mut">Reading trades…</p> : trades.list.length === 0 ? <p className="text-sm text-mut">{trades.error ? `Couldn't read trades (${trades.error}).` : "No trades yet."}</p> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left text-xs text-mut"><tr><th className="py-1">Side</th><th>SOL</th><th>{symbol}</th><th>Trader</th><th>Time</th></tr></thead>
                  <tbody>
                    {trades.list.map((t, i) => (
                      <tr key={`${t.sig}:${i}`} className="border-t border-line">
                        <td className={clsx("py-1", t.isBuy ? "text-up" : "text-down")}>{t.isBuy ? "Buy" : "Sell"}</td>
                        <td>{formatUnits(t.isBuy ? t.solAmount + t.fee + t.premium : t.solAmount - t.fee, 9, 4)}</td>
                        <td>{formatUnits(t.tokenAmount, 6, 0)}</td>
                        <td><a className="font-mono text-xs text-acc hover:underline" href={solanaExplorerUrl(cfg, "tx", t.sig)} target="_blank" rel="noreferrer">{shortSol(t.trader)}</a></td>
                        <td className="text-xs text-mut">{when(t.timestamp)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="sm-trade">
            <div className="flex items-center justify-between">
              <h2 id="sm-trade" className="label">Trade · {cfg.label}</h2>
            </div>
            {w.address ? <SolAccountBar cfg={cfg} w={w} balance={solBal} /> : null}
            <TradeBox cfg={cfg} view={v} w={w} solBal={solBal} tokBal={tokBal} symbol={symbol} busyRef={busyRef} onDone={() => setTick((t) => t + 1)} />
          </section>

          <SolanaCreatorFees cfg={cfg} view={v} mint={mint} symbol={symbol} w={w} solUsd={price && price.live && price.usd > 0 ? price.usd : null} busyRef={busyRef} onDone={() => setTick((t) => t + 1)} />
          <FeesBox cfg={cfg} view={v} w={w} isCreator={isCreator} busyRef={busyRef} onDone={() => setTick((t) => t + 1)} />

          <section className="glass space-y-1 p-4 text-xs text-mut">
            <p>Creator <a className="font-mono text-acc hover:underline" href={solanaExplorerUrl(cfg, "address", mk.creator)} target="_blank" rel="noreferrer">{shortSol(mk.creator)}</a> · launch #{mk.index.toString()}</p>
            <p><a className="text-acc hover:underline" href={solanaExplorerUrl(cfg, "address", mint)} target="_blank" rel="noreferrer">Token on explorer ↗</a> · <a className="text-acc hover:underline" href={solanaExplorerUrl(cfg, "address", v.addresses.market)} target="_blank" rel="noreferrer">Market account ↗</a></p>
          </section>
        </div>
      </div>
    </div>
  );
}

function TradeBox({ cfg, view, w, solBal, tokBal, symbol, busyRef, onDone }: {
  cfg: SolanaConfig; view: MarketView; w: ReturnType<typeof useSolanaWallet>; solBal: bigint | null; tokBal: bigint | null; symbol: string;
  busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const programId = cfg.programId as Address;
  const rpc = rpcFor(cfg);
  const mint = view.market.mint;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Executed | null>(null);
  const [qtick, setQtick] = useState(0);
  const decimals = side === "buy" ? 9 : 6;
  const raw = parseUnits(amt, decimals);
  const who = w.address ?? null;
  const key = `${side}:${raw ?? ""}:${who ?? ""}:${qtick}`;
  const [quote, setQuote] = useState<{ key: string; buy?: BuyQuote; sell?: SellQuote; error?: string } | null>(null);
  // A result or error belongs to the wallet that made it.
  useEffect(() => { setDone(null); setError(""); }, [who]);

  // The program's own quote, simulated (300 ms debounce). Without a wallet the buy is quoted for
  // a wallet that is neither the creator nor allowlisted, and the simulation is paid by the creator.
  useEffect(() => {
    if (raw === null || raw === 0n) { setQuote(null); return; }
    let live = true;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const payer = who ?? view.market.creator;
          const q = side === "buy"
            ? { buy: await quoteBuyOnChain(rpc, programId, mint, raw, who ?? SYSTEM_PROGRAM, payer) }
            : { sell: await quoteSellOnChain(rpc, programId, mint, raw, payer) };
          if (live) setQuote({ key, ...q });
        } catch (e) {
          if (live) setQuote({ key, error: explainSolError(e) });
        }
      })();
    }, 150);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, view]);

  // The chain's quote for exactly this input once it lands; until then the SAME program maths run locally on the
  // market state already read (lib/sol/curveQuote.ts, matched to the lamport against the program's fixtures), so the
  // number appears on every keystroke. Display only: submitting still waits for and re-takes the chain quote.
  const exact = quote && quote.key === key ? quote : null;
  const local = ((): { key: string; buy?: BuyQuote; sell?: SellQuote; error?: string } | null => {
    if (exact || !view?.market || raw === null || raw === 0n) return null;
    try { return side === "buy" ? { key, buy: quoteSolBuy(view.market, raw) } : { key, sell: quoteSolSell(view.market, raw) }; } catch { return null; }
  })();
  const cur = exact ?? local;
  const out = side === "buy" ? cur?.buy?.tokensOut : cur?.sell?.solOut;
  const minOut = out !== undefined ? withSlippage(out, slip) : undefined;
  const bounds = side === "buy" && cur?.buy && raw ? buyBounds(cur.buy, raw, slip) : null;
  const held = side === "buy" ? solBal : tokBal;
  const room = held === null ? null : side === "buy" ? (held > BUY_RESERVE ? held - BUY_RESERVE : 0n) : held;
  const short = room !== null && raw !== null && raw > room;
  const blocked = side === "buy" && cur?.buy ? (!cur.buy.allowed ? "This market is allowlist-only for now, and this wallet is not on the list." : cur.buy.maxTokens !== UNLIMITED && cur.buy.tokensOut > cur.buy.maxTokens ? `Max buy right now is ${formatUnits(cur.buy.maxTokens, 6, 0)} ${symbol} per transaction. Buy less.` : "") : "";
  const tooSmall = out !== undefined && out === 0n;

  const setPortion = (p: number) => {
    if (room === null) return;
    setAmt(formatUnits((room * BigInt(p)) / 100n, decimals).replace(/,/g, ""));
  };

  async function submit() {
    if (busyRef.current || raw === null || !exact || exact.error || minOut === undefined || minOut <= 0n || blocked) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setDone(null);
    try {
      const signer = w.capture();
      let ixs;
      if (side === "buy") {
        // A fresh quote at click time: min out and the spend bound come from it, never from the
        // typed budget alone (a graduating buy is bounded at its quoted cost plus slippage).
        const q = await quoteBuyOnChain(rpc, programId, mint, raw, signer.address, signer.address);
        if (!q.allowed) throw new Error("This market is allowlist-only for now, and this wallet is not on the list.");
        if (q.maxTokens !== UNLIMITED && q.tokensOut > q.maxTokens) throw new Error("That buy is larger than this market's max buy per transaction right now. Buy less.");
        ixs = await buildBuy(programId, signer.address, mint, buyBounds(q, raw, slip));
      } else {
        const q = await quoteSellOnChain(rpc, programId, mint, raw, signer.address);
        ixs = await buildSell(programId, signer.address, mint, raw, withSlippage(q.solOut, slip));
      }
      signer.check();
      const prepared = await prepareTx(rpc, programId, signer.address, ixs);
      const [ex] = await signAndSendAll({ rpc, programId, walletChain: cfg.walletChain, signer, prepared: [prepared] });
      if (!ex.returnData) throw new Error(`Confirmed (${shortSol(ex.signature)}), but the result could not be read.`);
      if (side === "buy") {
        const r = decodeBuyQuote(ex.returnData);
        const spent = r.solIn + r.fee + r.premium;
        setDone({ side, signature: ex.signature, text: `Bought ${formatUnits(r.tokensOut, 6, 2)} ${symbol} for ${formatUnits(spent, 9, 6)} SOL (fee ${formatUnits(r.fee, 9, 6)}${r.premium > 0n ? `, anti-snipe premium ${formatUnits(r.premium, 9, 6)} at ${pct(r.premiumBps)}` : ""})${r.refund > 0n ? `; ${formatUnits(r.refund, 9, 6)} SOL was never taken` : ""}${r.graduates ? ". The market graduated into its locked pool." : "."}` });
      } else {
        const r = decodeSellQuote(ex.returnData);
        setDone({ side, signature: ex.signature, text: `Sold ${formatUnits(raw, 6, 2)} ${symbol} for ${formatUnits(r.solOut, 9, 6)} SOL (fee ${formatUnits(r.fee, 9, 6)}).` });
      }
      setAmt("");
    } catch (e) {
      setError(explainSolError(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
      setQtick((t) => t + 1);
      onDone();
    }
  }

  if (!w.address) return <SolConnectList w={w} title="Connect a Solana wallet to trade" onError={setError} />;
  const unit = side === "buy" ? "SOL" : symbol;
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
          <span className="label">{side === "buy" ? "You pay (SOL)" : `You sell (${symbol})`}</span>
          <span className="text-[11px] text-mut">{held === null ? "balance -" : `${formatUnits(held, decimals, 4)} ${unit}`}</span>
        </span>
        <input className="input mt-1" inputMode="decimal" autoComplete="off" maxLength={40} disabled={busy} value={amt} onChange={(e) => setAmt(e.target.value.trim())} placeholder="0.0" aria-invalid={amt !== "" && raw === null} />
      </label>
      <div className="grid grid-cols-4 gap-1">
        {[25, 50, 75, 100].map((p) => (
          <button key={p} type="button" onClick={() => setPortion(p)} disabled={held === null || busy} className="rounded-md border border-white/10 py-1 text-[11px] text-mut transition hover:text-fg disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
        ))}
      </div>
      <div className="flex items-center gap-1 text-[11px] text-mut">
        <span className="mr-1">Slippage</span>
        {SLIPPAGE.map((b) => (
          <button key={b} type="button" disabled={busy} onClick={() => setSlip(b)} aria-pressed={slip === b} className={clsx("rounded-md border px-1.5 py-0.5 transition disabled:opacity-60", slip === b ? "border-acc/50 bg-acc/10 text-acc" : "border-white/10 hover:text-fg")}>{b / 100}%</button>
        ))}
      </div>
      <div className="space-y-1 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]" aria-live="polite">
        {cur?.error ? <span className="text-warn">{cur.error}</span> : out === undefined ? (
          <span className="text-mut">{raw === null ? (amt === "" ? "Enter an amount to get a quote from the chain." : `Enter a ${unit} amount like 1 or 0.5.`) : raw === 0n ? "Enter an amount above zero." : "Quoting on chain…"}</span>
        ) : (
          <>
            <div className="flex justify-between"><span className="text-mut">You receive</span><span className="num">{formatUnits(out, side === "buy" ? 6 : 9, 6)} {side === "buy" ? symbol : "SOL"}</span></div>
            <div className="flex justify-between"><span className="text-mut">Minimum after {slip / 100}% slippage</span><span className="num">{formatUnits(minOut ?? 0n, side === "buy" ? 6 : 9, 6)} {side === "buy" ? symbol : "SOL"}</span></div>
            <div className="flex justify-between"><span className="text-mut">Fee</span><span className="num">{formatUnits(side === "buy" ? cur!.buy!.fee : cur!.sell!.fee, 9, 6)} SOL</span></div>
            {side === "buy" && cur!.buy!.premium > 0n && <div className="flex justify-between"><span className="text-mut">Anti-snipe premium ({pct(cur!.buy!.premiumBps)}, falls to 0)</span><span className="num text-warn">{formatUnits(cur!.buy!.premium, 9, 6)} SOL</span></div>}
            {bounds && <div className="flex justify-between"><span className="text-mut">Spends at most (incl. fee)</span><span className="num">{formatUnits(bounds.maxSolCost, 9, 6)} SOL</span></div>}
            {side === "buy" && cur!.buy!.graduates && <div className="text-acc">This buy sells out the curve: it spends {formatUnits(cur!.buy!.solIn + cur!.buy!.fee + cur!.buy!.premium, 9, 6)} SOL and the rest is never taken; the market graduates into its locked pool.</div>}
            {side === "buy" && cur!.buy!.maxTokens !== UNLIMITED && <div className="flex justify-between text-mut"><span>Max buy per transaction now</span><span className="num">{formatUnits(cur!.buy!.maxTokens, 6, 0)} {symbol}</span></div>}
            {blocked && <div className="text-warn">{blocked}</div>}
            {tooSmall && <div className="text-warn">That amount is too small to trade.</div>}
          </>
        )}
      </div>
      {short && <p className="text-[11px] text-warn">{side === "buy" ? "Not enough SOL for that amount plus fees (and the token account's rent on a first buy)." : `You hold less ${symbol} than that.`}</p>}
      <button type="button" onClick={submit} disabled={busy || raw === null || !exact || !!exact.error || minOut === undefined || minOut <= 0n || short || !!blocked || w.wrongNetwork}
        className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")}>
        {busy && <SolSpinner />}
        {busy ? "Confirm in your wallet…" : side === "buy" ? `Buy ${symbol}` : `Sell ${symbol}`}
      </button>
      {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
      {done && (
        <p className="rounded border border-up/30 bg-up/5 p-2 text-[11px] text-up" role="status">
          {done.text} <a className="underline" href={solanaExplorerUrl(cfg, "tx", done.signature)} target="_blank" rel="noreferrer">View ↗</a>
        </p>
      )}
      <p className="text-center text-[10px] text-mut">Quotes come from the program itself. Each transaction is simulated before your wallet opens. Network fees are extra.</p>
    </div>
  );
}

function FeesBox({ cfg, view, w, isCreator, busyRef, onDone }: {
  cfg: SolanaConfig; view: MarketView; w: ReturnType<typeof useSolanaWallet>; isCreator: boolean; busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const programId = cfg.programId as Address;
  const rpc = rpcFor(cfg);
  const m = view.market;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const owed = m.creatorFeesUnclaimed + m.treasuryFeesUnclaimed;
  const claim = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setMsg(null);
    try {
      const signer = w.capture();
      const prepared = await prepareTx(rpc, programId, signer.address, [claimFeesIx(programId, view.addresses.market, m.creator, m.treasury)]);
      const [ex] = await signAndSendAll({ rpc, programId, walletChain: cfg.walletChain, signer, prepared: [prepared] });
      const ev = ex.events.find((e) => e.name === "FeesClaimed");
      setMsg({ ok: true, text: ev && ev.name === "FeesClaimed" ? `Paid ${formatUnits(ev.creatorAmount, 9, 6)} SOL to the creator and ${formatUnits(ev.treasuryAmount, 9, 6)} SOL to the treasury.` : "Claimed." });
    } catch (e) {
      setMsg({ ok: false, text: explainSolError(e) });
    } finally {
      busyRef.current = false;
      setBusy(false);
      onDone();
    }
  }, [busyRef, w, rpc, programId, view.addresses.market, m.creator, m.treasury, cfg.walletChain, onDone]);

  const share = useMemo(() => (m.creatorShareBps > 0n ? `${pct(m.creatorShareBps)} of each trade fee` : "no share of the trade fee"), [m.creatorShareBps]);
  return (
    <section className="glass space-y-2 p-4 text-sm" aria-labelledby="sm-fees">
      <h2 id="sm-fees" className="font-medium">Fees</h2>
      <p className="text-xs text-mut">The creator gets {share} on this market (fixed at launch); fees wait in the market until claimed. Claiming is open to anyone and always pays the market&apos;s own creator and treasury.</p>
      <dl className="grid grid-cols-2 gap-2 text-xs">
        <div><dt className="text-mut">Creator, unclaimed</dt><dd className="num">{formatUnits(m.creatorFeesUnclaimed, 9, 6)} SOL</dd></div>
        <div><dt className="text-mut">Creator, all time</dt><dd className="num">{formatUnits(m.creatorFees, 9, 6)} SOL</dd></div>
        <div><dt className="text-mut">Treasury, unclaimed</dt><dd className="num">{formatUnits(m.treasuryFeesUnclaimed, 9, 6)} SOL</dd></div>
        <div><dt className="text-mut">Treasury, all time</dt><dd className="num">{formatUnits(m.treasuryFees, 9, 6)} SOL</dd></div>
      </dl>
      {isCreator && (
        <button type="button" className="btn btn-primary w-full" disabled={busy || owed === 0n || w.wrongNetwork} onClick={claim}>
          {busy ? <span className="inline-flex items-center gap-2"><SolSpinner /> Confirm in your wallet…</span> : owed === 0n ? "Nothing to claim" : `Claim ${formatUnits(m.creatorFeesUnclaimed, 9, 6)} SOL`}
        </button>
      )}
      {msg && <p className={clsx("text-xs", msg.ok ? "text-up" : "text-danger")} role="status">{msg.text}</p>}
    </section>
  );
}
