"use client";
// Not enough ETH on Ink: pay with what the same wallet holds on another chain (one tap changes "Pay with"), or bring ETH
// over with the site's own Bridge. And for somebody who holds a token and no ETH at all: the little that a sale's network
// fee takes, brought over with one confirmation. Shown by the trade box under its button.
import Link from "next/link";
import { useState } from "react";
import type { Address } from "viem";
import { ArrowRight } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { patient, payerFor, quoteBridge, RelayError } from "@/lib/client/relay";
import { fmtWei } from "@/lib/format";
import { FOR_GAS, gasLine, holding, paidLine } from "@/lib/inkpad/brought";
import { INKPAD } from "@/lib/inkpad/site";
import { dollars } from "@/lib/inkpad/dollars";
import { carriedUsd } from "@/lib/inkpad/swap/loss";
import { GAS_TOPUP, type RelayOrigin } from "@/lib/relayBuy";
import { payThere, useInkPaid } from "./useInkPayFrom";

/** What is brought over for the network's fee: enough for many trades (one costs 0.0000004 to 0.000005 ETH). */
export const INK_GAS: bigint = GAS_TOPUP[INKPAD.chainId] ?? 3n * 10n ** 14n;
/** What bringing that little may cost, in dollars: it is worth less than one itself. */
const DEAR_GAS = 1;
const BTN = "btn-ghost flex flex-auto items-center justify-center gap-2 px-3 text-center leading-tight"; // (on a narrow phone the words stand on two lines, whole)

export function InkGetEth({ from, onPay }: { from?: RelayOrigin | null; onPay?: () => void }) {
  return (
    <div className="mt-2 flex gap-2">
      {from ? <button type="button" onClick={onPay} className={BTN} data-ink-pay-from={from.chainId}>Pay from {from.chain}</button> : null}
      <Link href={`${INKPAD.home}/bridge`} prefetch={false} className={BTN} data-ink-get-eth><span>{from ? "Bridge" : `Bridge ETH to ${INKPAD.chainLabel}`}</span> <ArrowRight size={15} aria-hidden /></Link>
    </div>
  );
}

/** Selling with no ETH on Ink. `from`: a coin elsewhere that covers it. */
export function InkNeedGas({ from, who, onArrived }: { from: RelayOrigin | null; who: Address; onArrived: () => void }) {
  const toast = useToast(), [step, setStep] = useState("");
  // (followed like any payment from another chain: also after a reload, and no second one is offered in between)
  const { paid, holds, follow, drop } = useInkPaid(FOR_GAS, who, (p, s) => {
    if (s !== "success") toast({ kind: "err", text: `It did not go through. The money goes back to your wallet on ${p.chain}.` });
    else if (holding(p, Date.now())) toast({ kind: "ok", text: `${fmtWei(INK_GAS, 18, "ETH")} arrived on ${INKPAD.chainLabel}. You can sell now.` });
    onArrived();
  });
  async function bring(o: RelayOrigin) {
    const user = payerFor(o);
    if (!user || step) return;
    setStep("Getting the price…");
    try {
      const q = await patient(() => quoteBridge({ chain: INKPAD.chainKey, purpose: "gas", origin: o, user, recipient: who }), () => setStep("Relay is busy. Asking again…"));
      const cost = carriedUsd(q);
      if (cost !== null && cost > DEAR_GAS) throw new Error(`Bringing ${fmtWei(INK_GAS, 18, "ETH")} from ${o.chain} would cost about ${dollars(cost)} just now, so nothing was sent. The bridge has other networks.`);
      const said = await payThere(q, user, { chain: o.chain, chainId: o.chainId, coin: o.symbol, token: FOR_GAS, symbol: "ETH", who }, { follow, drop, step: setStep });
      if (said) toast({ kind: said.kind, text: said.text });
    } catch (e) { toast({ kind: "err", text: e instanceof RelayError && e.busy ? "Relay is busy just now. Nothing was sent. Try again in a minute." : (e as Error)?.message || "It did not go through. Nothing was sent." }); }
    finally { setStep(""); }
  }
  const now = !paid || !holds ? step : paid.unsure ? paidLine(paid, Date.now()) : "On its way to Ink…", late = paid ? gasLine(paid, Date.now()) : null;
  return (
    <div className="mt-2.5" data-ink-need-gas>
      <p className="text-center text-[12.5px] text-mut">A sale needs a little ETH on {INKPAD.chainLabel} for the network fee.</p>
      <div className="mt-2 flex flex-col gap-2">
        {late ? <p className="ink-told !mt-0" role="status">{late}</p> : null}
        {now || from ? <button type="button" disabled={!!now} onClick={() => { if (from) void bring(from); }} className={BTN} data-ink-bring-gas={from?.chainId ?? paid?.chainId}>{now || `Bring ${fmtWei(INK_GAS, 18, "ETH")} from ${from!.chain}`}</button> : null}
        {now ? null : <Link href={`${INKPAD.home}/bridge`} prefetch={false} className={BTN} data-ink-get-eth><span>{from ? "Bridge" : `Bridge ETH to ${INKPAD.chainLabel}`}</span> <ArrowRight size={15} aria-hidden /></Link>}
      </div>
    </div>
  );
}
