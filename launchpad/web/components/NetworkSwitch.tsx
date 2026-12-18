"use client";
// A wrong-network state that is visible everywhere, not discovered mid-signature.
//
// Every write path already switches chains imperatively before it sends, so this was always
// recoverable - but the wallet asked mid-flow, and a declined switch surfaced as a failed
// trade instead of "you are on the wrong network". One chip in the header fixes it in a click,
// on whatever page someone happens to be on.
import { useChain } from "./ChainProvider";
import { useNetwork } from "@/lib/client/useNetwork";
import { ChainLogo } from "./ChainLogo";
import { useEffect } from "react";
import { useHub } from "@/lib/client/wallets/useWallets";
import { shouldAutoSwitch } from "@/lib/client/wallets/connectFlow";

// One automatic switch per fresh connect (the chip renders twice: phone and desktop).
let autoDoneAt = 0;

export function NetworkSwitch({ compact = false }: { compact?: boolean }) {
  const { chain, cfg } = useChain();
  const net = useNetwork(chain);
  // Just connected an EVM wallet from the sheet and it sits on another chain: ask it to switch (or add) this page's
  // chain right away, once, instead of leaving a "wrong network" for the visitor to find. Declining leaves the chip.
  const jc = useHub().justConnected;
  const { wrong, switchNow } = net;
  useEffect(() => {
    if (!shouldAutoSwitch(jc, wrong, autoDoneAt, Date.now())) return;
    autoDoneAt = jc!.at;
    void switchNow();
  }, [jc, wrong, switchNow]);
  if (!net.wrong) return null;

  // A failed switch used to live only in the button's title: invisible on a phone (no hover) and easy to miss on a
  // desktop, so the chip just "did nothing". Said under the chip instead (pinned to the screen's width on a phone).
  // A declined switch is the user's choice and stays quiet (useNetwork clears it).
  return (
    <span className="relative flex shrink-0">
      <button
        type="button"
        onClick={net.switchNow}
        disabled={net.switching}
        title={net.error || `Your wallet is on another network. Switch to ${net.targetLabel}.`}
        className="flex shrink-0 items-center gap-1.5 rounded-xl border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] font-semibold text-warn transition hover:bg-warn/20 disabled:opacity-60"
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
        {!compact && <ChainLogo bare chainKey={cfg.key} color={cfg.color} label={net.targetLabel} size={13} />}
        {net.switching ? "Switching…" : compact ? "Switch" : `Switch to ${net.targetLabel}`}
      </button>
      {net.error && !net.switching && (
        <span
          role="alert"
          className="fixed inset-x-4 top-16 z-50 break-words rounded-lg border border-danger/40 bg-panel px-3 py-2 text-[11px] leading-snug text-danger shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-1 sm:w-72"
        >
          {net.error}
        </span>
      )}
    </span>
  );
}
