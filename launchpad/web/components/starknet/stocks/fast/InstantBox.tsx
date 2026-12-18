"use client";
// STARKPad stocks fast lane, INSTANT MODE: the trade box's primary path. Like a DEX swap: one price, signed by
// STARKPad's quote key and checked in this browser (signature against the pinned key, amounts, and this browser's own
// KyberSwap price), then ONE Starknet transaction of two calls (approve the exact amount, swap) that completes whole or
// reverts whole. The minimum is computed here from what is displayed. Before the wallet opens the exact two calls are
// simulated; an expired or used price offers a one-tap new price, and a size instant can't take says so BEFORE the
// confirm and hands over to the fast order path (onFallback). A trade row appears only from the success receipt.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { SN_USDC } from "@/lib/starknet/stockRoute";
import { USDG } from "@/lib/starknet/stockRouteB";
import type { FastConfig, FastSide, FastStock } from "@/lib/starknet/stockFast";
import { swapCalls } from "@/lib/starknet/stockFastAbi";
import { INSTANT, instantBuyFee, instantLeftS, instantMinOut, instantOf, instantProblems, type InstantWire } from "@/lib/starknet/stockFastInstant";
import { expectStockFastSwap } from "@/lib/starknet/stockFastSign";
import { instantCheckApi, instantQuoteApi, instantResultApi, ownKyberOut, type InstantResultView } from "./api";
import { DASH, amt, pct, usd } from "./view";

type Done = { quoteId: string; tx: string; view: InstantResultView };

export function InstantBox({ stock, config, ack, live, onFallback }: { stock: FastStock; config: FastConfig; ack: boolean; live: boolean; onFallback(text: string): void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [side, setSide] = useState<FastSide>("buy");
  const [text, setText] = useState("");
  const [wire, setWire] = useState<InstantWire | null>(null);
  const [note, setNote] = useState<{ text: string; requote: boolean } | null>(null);
  const [busy, setBusy] = useState("");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [sent, setSent] = useState<Done | null>(null);

  const amount = useMemo(() => { const v = decimalToRawExact(text, side === "buy" ? 6 : stock.decimals); return v && v > 0n ? v : null; }, [text, side, stock.decimals]);
  useEffect(() => { setWire(null); setNote(null); }, [amount, side, address]);
  useEffect(() => { const i = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 500); return () => clearInterval(i); }, []);
  // the trade's result: polled until the receipt says success (row) or revert (plain message), never assumed
  useEffect(() => {
    if (!sent || sent.view.status !== "pending") return;
    const i = setInterval(async () => {
      const v = await instantResultApi(sent.quoteId, sent.tx).catch(() => null);
      if (v && v.status !== "pending") setSent((s) => (s && s.tx === sent.tx ? { ...s, view: v } : s));
    }, 800);
    return () => clearInterval(i);
  }, [sent]);

  const left = wire ? instantLeftS(wire, now) : 0;
  const fresh = !!wire && left >= INSTANT.minLeftS;

  async function getPrice() {
    if (!address || !amount) return;
    setBusy("Getting a price...");
    setNote(null);
    try {
      const a = await instantQuoteApi({ side, ticker: stock.ticker, user: address, amount });
      if (a.lane !== "instant") {
        setWire(null);
        if (a.lane === "order") onFallback(a.text);
        else setNote({ text: a.text, requote: a.retryAfterS !== null });
        return;
      }
      setBusy("Checking the price in your browser...");
      const w = a.wire;
      const own = side === "buy" ? await ownKyberOut(USDG, stock.stock, amount - instantBuyFee(amount, w.feeBps)) : await ownKyberOut(stock.stock, USDG, amount);
      const problems = instantProblems(w, { side, stock, usdc: SN_USDC, user: address, amountIn: amount, quoteKey: config.quoteKey ?? "0x0", nowS: Math.floor(Date.now() / 1000), feeBps: w.feeBps, ownRouteOut: own });
      if (problems.length) { setWire(null); setNote({ text: `${problems[0]} Nothing was signed.`, requote: true }); return; }
      setWire(w);
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : "No instant price right now.", requote: true });
    } finally { setBusy(""); }
  }

  async function trade() {
    if (!conn || !address || !wire || !amount) return;
    const q = instantOf(wire), minOut = instantMinOut(q);
    try {
      setBusy("Checking the trade on Starknet...");
      const c = await instantCheckApi({ quoteId: wire.quoteId, user: address, minOut });
      if (!c.ok) {
        setWire(null);
        if (c.fix === "fallback") onFallback(c.text);
        else setNote({ text: `${c.text}${c.fix === "requote" ? "" : " Nothing was sent."}`, requote: c.fix === "requote" });
        return;
      }
      const calls = swapCalls({ escrow: wire.escrow, usdc: SN_USDC, quote: q, minOut, sig: wire.sig });
      expectStockFastSwap(address, calls, `STARKPad stocks instant: ${side} ${stock.symbol}`);
      setBusy("Confirm in your wallet...");
      const tx = await executeStarknet(conn, calls);
      setSent({ quoteId: wire.quoteId, tx, view: { status: "pending" } });
      setWire(null);
      setText("");
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled: nothing was sent." : m });
    } finally { setBusy(""); }
  }

  const q = wire ? instantOf(wire) : null;
  const buy = side === "buy";
  const lines: { label: string; value: string }[] = [
    { label: "Price per share", value: wire ? usd(wire.priceUsd6) : DASH },
    { label: "STARKPad fee", value: wire ? `${pct(wire.feeBps)} (${usd(wire.fee6)})` : DASH },
    { label: "You get", value: q ? (buy ? `${amt(q.amountOut, stock.decimals)} ${stock.symbol}` : `${usd(wire!.net6)} USDC`) : DASH },
    { label: "Minimum you get", value: q ? (buy ? `${amt(instantMinOut(q), stock.decimals)} ${stock.symbol}` : `${usd(instantMinOut(q))} USDC`) : DASH },
    { label: "Price valid for", value: wire ? `${left} s` : DASH },
  ];
  const label = !live ? "Trading opens soon" : busy || (!ack ? "Confirm the notice above" : !address ? "Connect a Starknet wallet" : !amount ? "Enter an amount" : !wire ? "Get instant price" : !fresh ? "Get a new price" : buy ? `Buy ${stock.symbol} now` : `Sell ${stock.symbol} now`);
  const can = live && ack && !!address && !!amount && !busy;
  const v = sent?.view;

  return (
    <div className="glass space-y-3 rounded-3xl p-4 sm:p-5" data-testid="sn-stocks-instant">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] font-semibold text-white">Instant: one transaction, done in seconds</p>
        <div className="grid grid-cols-2 rounded-xl border border-white/[0.06] bg-black/25 p-0.5 text-[12px]" role="tablist" aria-label="Side">
          {(["buy", "sell"] as const).map((s) => (
            <button key={s} type="button" role="tab" aria-selected={side === s} onClick={() => { setSide(s); setText(""); }} className={clsx("rounded-lg px-3 py-1 font-semibold", side === s ? "bg-white/10 text-white" : "text-mut")}>{s === "buy" ? "Buy" : "Sell"}</button>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-2 rounded-2xl border border-white/[0.07] bg-black/20 px-4 py-3">
        <input inputMode="decimal" value={text} onChange={(e) => setText(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0" aria-label={buy ? "USDC to pay" : `${stock.symbol} to sell`} className="min-w-0 flex-1 bg-transparent text-xl font-semibold text-white outline-none" data-testid="sn-stocks-instant-amount" />
        <span className="shrink-0 text-[13px] font-semibold text-mut">{buy ? "USDC" : stock.symbol}</span>
      </div>
      <dl className="space-y-1 text-[12px]" data-testid="sn-stocks-instant-quote">
        {lines.map((l) => (<div key={l.label} className="flex items-baseline justify-between gap-3"><dt className="text-mut">{l.label}</dt><dd className="text-right font-medium text-fg/90">{l.value}</dd></div>))}
      </dl>
      {wire && fresh && (
        <p className="rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-[11.5px] text-mut" data-testid="sn-stocks-instant-signs">
          Your wallet signs one transaction: approve exactly {buy ? `${amt(q!.amountIn, 6, 2)} USDC` : `${amt(q!.amountIn, stock.decimals)} ${stock.symbol}`} to STARKPad&apos;s stock escrow, then the swap at this price. It completes whole or not at all.
        </p>
      )}
      {note && (
        <p className="rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-[12px] text-amber-200" data-testid="sn-stocks-instant-note">{note.text}</p>
      )}
      <button type="button" disabled={!can} onClick={() => void (wire && fresh ? trade() : getPrice())} className={clsx("w-full rounded-2xl px-4 py-3 text-[14px] font-semibold transition", can ? "bg-white text-black hover:bg-white/90" : "cursor-not-allowed bg-white/10 text-mut")} data-testid="sn-stocks-instant-go">{label}</button>
      {sent && (
        <div className="rounded-xl border border-white/[0.08] bg-black/20 px-3 py-2 text-[12px]" data-testid="sn-stocks-instant-status">
          {v?.status === "pending" && <p className="text-white">Sent: waiting for Starknet to confirm it.</p>}
          {/* a trade row only from the success receipt */}
          {v?.status === "done" && (
            <p className="font-semibold text-emerald-300" data-testid="sn-stocks-instant-row">
              {v.swap.side === "buy" ? `Bought ${amt(v.swap.received, stock.decimals)} ${stock.symbol} for ${amt(v.swap.paid, 6, 2)} USDC` : `Sold ${amt(v.swap.paid, stock.decimals)} ${stock.symbol} for ${amt(v.swap.received, 6, 2)} USDC`}
            </p>
          )}
          {v?.status === "reverted" && <p className="text-amber-200">{v.text} Nothing changed in your wallet except the network fee.</p>}
        </div>
      )}
    </div>
  );
}
export default InstantBox;
