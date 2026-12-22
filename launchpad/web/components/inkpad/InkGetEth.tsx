"use client";
// Not enough ETH on Ink: pay with what the same wallet holds on another chain (one tap changes "Pay with"), or bring ETH
// over with the site's own Bridge. Shown by the trade box under its button.
import Link from "next/link";
import { ArrowRight } from "@/components/icons";
import { INKPAD } from "@/lib/inkpad/site";
import type { RelayOrigin } from "@/lib/relayBuy";

export function InkGetEth({ from, onPay }: { from?: RelayOrigin | null; onPay?: () => void }) {
  return (
    <div className="mt-2 flex gap-2">
      {from ? <button type="button" onClick={onPay} className="btn-ghost flex min-w-0 flex-1 items-center justify-center" data-ink-pay-from={from.chainId}><span className="truncate">Pay from {from.chain}</span></button> : null}
      <Link href={`${INKPAD.home}/bridge`} className="btn-ghost flex min-w-0 flex-1 items-center justify-center gap-2" data-ink-get-eth>{from ? "Bridge" : `Bridge ETH to ${INKPAD.chainLabel}`} <ArrowRight size={15} aria-hidden /></Link>
    </div>
  );
}
