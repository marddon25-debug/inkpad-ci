"use client";
// The pressed button's words while a trade or a launch is on its way (lib/inkpad/tradeStep.ts says them).
import { useEffect, useState } from "react";
import { stepNow, stepText, TRADE_STEP } from "@/lib/inkpad/tradeStep";

/** `busy` is set in the same press that calls newTrade(). */
export function useTradeStep(busy: boolean, ready?: string): string | null {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!busy) return;
    const on = () => setText(stepText(stepNow(), ready));
    window.addEventListener(TRADE_STEP, on);
    on();
    return () => { window.removeEventListener(TRADE_STEP, on); setText(null); };
  }, [busy, ready]);
  return text;
}
