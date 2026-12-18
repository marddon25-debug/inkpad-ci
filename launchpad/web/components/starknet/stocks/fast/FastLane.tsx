"use client";
// STARKPad stocks fast lane (design S v2): the trade box's fast path. One Starknet signature of two calls the box
// spells out (no blind signing), a quote this browser checks against its own KyberSwap price before the wallet opens,
// a timeline whose times come from constants, and a status that shows a trade ONLY once the fill's success receipt is
// accepted (owner rule: "sent" is a status, never a row). When the lane can't take the order it says why and points
// at the standard route below; when an order can't be filled it shows the refund, which needs nothing from the user.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { SN_USDC } from "@/lib/starknet/stockRoute";
import { USDG } from "@/lib/starknet/stockRouteB";
import { FAST, buySpend, fastTimeline, localOrderId, orderOf, quoteProblems, randomNonce, type FastConfig, type FastOrderView, type FastSide, type FastStock } from "@/lib/starknet/stockFast";
import { openCalls, refundCall } from "@/lib/starknet/stockFastAbi";
import { expectStockFastOrder } from "@/lib/starknet/stockFastSign";
import { fastOrderApi, fastQuoteApi, fastSubmittedApi, ownKyberOut, type FastAnswer } from "./api";
import { amt, fastHeadline, limitsText, quoteLines, signLines } from "./view";

const SLIPPAGES = [FAST.slippage.def, 50, FAST.slippage.max];
type Active = { id: string; side: FastSide; view: FastOrderView | null; tx: string };

export function FastLane({ stock, config, ack, live }: { stock: FastStock; config: FastConfig; ack: boolean; live: boolean }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [side, setSide] = useState<FastSide>("buy");
  const [text, setText] = useState("");
  const [slip, setSlip] = useState<number>(FAST.slippage.def);
  const [answer, setAnswer] = useState<FastAnswer | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [active, setActive] = useState<Active | null>(null);
  const seq = useRef(0);

  const amount = useMemo(() => { const v = decimalToRawExact(text, side === "buy" ? 6 : stock.decimals); return v && v > 0n ? v : null; }, [text, side, stock.decimals]);

  const preview = useCallback(async () => {
    if (!amount || !address || !live || !ack) { setAnswer(null); setWhy(null); return; }
    const n = ++seq.current;
    try {
      const a = await fastQuoteApi({ side, ticker: stock.ticker, user: address, amount, slippageBps: slip });
      if (n === seq.current) { setAnswer(a); setWhy(null); }
    } catch (e) {
      if (n === seq.current) { setAnswer(null); setWhy(e instanceof Error ? e.message : "No fast quote right now."); }
    }
  }, [amount, address, live, ack, side, stock.ticker, slip]);
  // one quote per change, after a pause (the endpoint allows few per minute); it is asked again on the click
  useEffect(() => { setAnswer(null); const t0 = setTimeout(() => void preview(), 600); return () => clearTimeout(t0); }, [preview]);

  // the order's status, until it is final
  useEffect(() => {
    if (!active || active.view?.final) return;
    const i = setInterval(async () => {
      const v = await fastOrderApi(active.id).catch(() => null);
      if (v) setActive((a) => (a && a.id === active.id ? { ...a, view: v } : a));
    }, 1_000);
    return () => clearInterval(i);
  }, [active]);

  const quote = answer?.lane === "fast" ? answer.quote : null;
  const feeBps = answer?.lane === "fast" ? answer.feeBps : null;
  const lines = quoteLines(quote, stock, feeBps);

  async function go() {
    if (!conn || !address || !amount) return;
    try {
      setBusy("Getting your order...");
      // a fresh quote for the click, then this browser's own price for the same trade
      const a = await fastQuoteApi({ side, ticker: stock.ticker, user: address, amount, slippageBps: slip });
      setAnswer(a);
      if (a.lane !== "fast") { toast({ kind: "err", text: `${a.text} Nothing was signed.` }); return; }
      setBusy("Checking it in your browser...");
      const q = a.quote;
      const own = side === "buy" ? await ownKyberOut(USDG, stock.stock, buySpend(amount, a.feeBps).spend6) : await ownKyberOut(stock.stock, USDG, amount);
      const problems = quoteProblems(q, { side, stock, solverSn: config.solverSn, usdc: SN_USDC, user: address, amountIn: amount, slippageBps: slip, feeBps: a.feeBps, ownKyberOut: own, nowS: Math.floor(Date.now() / 1000) });
      if (a.feeBps > 50) problems.push("The quote's STARKPad fee is above 0.5%.");
      if (problems.length) { toast({ kind: "err", text: `${problems[0]} Nothing was signed.` }); return; }
      // the nonce is picked here, now, and never sent anywhere before the transaction
      const nonce = randomNonce(), order = orderOf(q, nonce), id = localOrderId(q, nonce);
      const calls = openCalls({ escrow: q.escrow, usdc: SN_USDC, order });
      expectStockFastOrder(address, calls, `STARKPad stocks fast lane: ${side} ${stock.symbol}`);
      setBusy("Confirm in your wallet...");
      const tx = await executeStarknet(conn, calls);
      setActive({ id, side, view: null, tx });
      setText("");
      void fastSubmittedApi({ quoteId: q.quoteId, orderId: id, tx }).catch(() => {});
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled: nothing was sent." : m });
    } finally {
      setBusy("");
    }
  }
  async function refundMyself() {
    if (!conn || !active) return;
    try { await executeStarknet(conn, [refundCall(stock.escrow, active.id)]); toast({ kind: "ok", text: "Refund sent. It shows here once it lands." }); }
    catch (e) { toast({ kind: "err", text: walletError(e) }); }
  }

  const v = active?.view ?? null;
  const pastDeadline = !!v && !v.final && Date.now() / 1000 > v.deadline + 2;
  const label = !live ? "Trading opens soon" : busy || (!ack ? "Confirm the notice above" : !address ? "Connect a Starknet wallet" : !amount ? "Enter an amount" : answer && answer.lane !== "fast" ? "Use the standard route below" : side === "buy" ? `Buy ${stock.symbol} fast` : `Sell ${stock.symbol} fast`);
  const can = live && ack && !!address && !!amount && !busy && answer?.lane === "fast";

  return (
    <div className="glass space-y-3 rounded-3xl p-4 sm:p-5" data-testid="sn-stocks-fast">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] font-semibold text-white">{fastHeadline(side, side === "buy" ? amount : null)}</p>
        <div className="grid grid-cols-2 rounded-xl border border-white/[0.06] bg-black/25 p-0.5 text-[12px]" role="tablist" aria-label="Side">
          {(["buy", "sell"] as const).map((s) => (
            <button key={s} type="button" role="tab" aria-selected={side === s} onClick={() => { setSide(s); setText(""); }} className={clsx("rounded-lg px-3 py-1 font-semibold", side === s ? "bg-white/10 text-white" : "text-mut")}>{s === "buy" ? "Buy" : "Sell"}</button>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-2 rounded-2xl border border-white/[0.07] bg-black/20 px-4 py-3">
        <input inputMode="decimal" value={text} onChange={(e) => setText(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0" aria-label={side === "buy" ? "USDC to pay" : `${stock.symbol} to sell`} className="min-w-0 flex-1 bg-transparent text-xl font-semibold text-white outline-none" data-testid="sn-stocks-fast-amount" />
        <span className="shrink-0 text-[13px] font-semibold text-mut">{side === "buy" ? "USDC" : stock.symbol}</span>
      </div>
      <div className="flex items-center gap-1.5 text-[11px] text-mut">
        <span>Slippage</span>
        {SLIPPAGES.map((s) => (<button key={s} type="button" onClick={() => setSlip(s)} className={clsx("rounded-full border px-2 py-0.5", slip === s ? "border-white/30 text-white" : "border-white/10")}>{s / 100}%</button>))}
        <span className="ml-auto">{limitsText()}</span>
      </div>

      <dl className="space-y-1 text-[12px]" data-testid="sn-stocks-fast-quote">
        {lines.map((l) => (
          <div key={l.label}>
            <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">{l.label}</dt><dd className="text-right font-medium text-fg/90">{l.value}</dd></div>
            {l.note && quote && <p className="text-[11px] text-mut">{l.note}</p>}
          </div>
        ))}
      </dl>

      {quote && (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-[11.5px] text-mut" data-testid="sn-stocks-fast-signs">
          <p className="font-semibold text-fg/90">Your wallet signs one transaction with two steps</p>
          {signLines(quote, stock).map((s) => <p key={s}>{s}</p>)}
        </div>
      )}
      {(why || (answer && answer.lane !== "fast")) && (
        <p className="rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-[12px] text-amber-200" data-testid="sn-stocks-fast-fallback">
          {answer && answer.lane !== "fast" ? answer.text : why}{" "}
          {answer?.lane === "standard" ? "The standard route below can take this order: it is slower, and it is open." : answer?.lane === "none" ? "" : ""}
        </p>
      )}
      <button type="button" disabled={!can} onClick={() => void go()} className={clsx("w-full rounded-2xl px-4 py-3 text-[14px] font-semibold transition", can ? "bg-white text-black hover:bg-white/90" : "cursor-not-allowed bg-white/10 text-mut")} data-testid="sn-stocks-fast-go">{label}</button>

      {active && (
        <div className="space-y-2 rounded-xl border border-white/[0.08] bg-black/20 px-3 py-2 text-[12px]" data-testid="sn-stocks-fast-status">
          <ol className="space-y-1">
            {fastTimeline(v ?? { side: active.side, step: "opened", refund: "none" }).map((r) => (
              <li key={r.step} className={clsx("flex items-center gap-2", r.status === "done" ? "text-emerald-300" : r.status === "now" ? "text-white" : "text-mut")}>
                <span aria-hidden className={clsx("h-1.5 w-1.5 rounded-full", r.status === "done" ? "bg-emerald-400" : r.status === "now" ? "animate-pulse bg-white" : "bg-white/20")} />
                {r.label}
              </li>
            ))}
          </ol>
          {/* a trade row only with the fill's success receipt */}
          {v?.showRow && (
            <p className="font-semibold text-emerald-300" data-testid="sn-stocks-fast-row">
              {v.side === "buy" ? `Bought ${amt(v.received, stock.decimals)} ${stock.symbol} for ${amt(v.amountIn, 6, 2)} USDC` : `Sold ${amt(v.amountIn, stock.decimals)} ${stock.symbol} for ${amt(v.received, 6, 2)} USDC`}
            </p>
          )}
          {v?.refund === "pending" && <p className="text-amber-200">{v.note ?? "Your funds are on their way back."}</p>}
          {v?.refund === "done" && <p className="text-amber-200">Refunded: your {v.side === "buy" ? "USDC" : stock.symbol} is back in your wallet. No trade was made.</p>}
          {pastDeadline && v?.refund !== "done" && !v?.showRow && (
            <button type="button" onClick={() => void refundMyself()} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11.5px] text-white hover:bg-white/5">Send my refund now</button>
          )}
        </div>
      )}
    </div>
  );
}
export default FastLane;
