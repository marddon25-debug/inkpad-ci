"use client";
// /swap/elysium: UniPad's swap on Elysium (99901), laid out like the Arc swap (/swap): the same network row and card.
// Its own page because Elysium isn't a served chain of the Arc swap (lib/chains.ts keeps it hidden until its pad is
// listed); the /swap network row links here like Starknet's trade.
import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { ElysiumSwapCard } from "@/components/elysium/ElysiumSwapCard";
import { AddElysiumButton } from "@/components/elysium/AddElysiumButton";
import { SwapNetworks } from "@/components/NetworkPicker";
import css from "@/components/elysium/elysiumTheme.module.css";

// The token picker renders in a portal outside the themed wrapper, so while this page is open the palette also rides on
// <html data-chain-theme="elysium"> (removed on leave: every other page keeps UniPad's look).
const PORTAL_THEME = `html[data-chain-theme="elysium"]{--acc-rgb:52 183 221;--acc2-rgb:111 205 232;--ui-rgb:52 183 221;--ui2-rgb:147 217 238;--surface-rgb:15 42 48;--surface-strong-rgb:5 29 34}`;

function Inner() {
  const token = useSearchParams().get("token") ?? undefined;
  useEffect(() => {
    const el = document.documentElement;
    el.setAttribute("data-chain-theme", "elysium");
    return () => el.removeAttribute("data-chain-theme");
  }, []);
  return (
    <div className="mx-auto w-full max-w-[504px]">
      <style>{PORTAL_THEME}</style>
      <SwapNetworks elysium />
      {/* Elysium's colours, scoped here: the Arc swap's layout and parts, Kinetiq/Elysium's brand scale */}
      <div data-chain="elysium" className={css.theme}>
        <div className="mb-3 flex items-end justify-between px-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-white">Swap</h1>
          <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${css.badge}`}>Elysium</span>
        </div>
        <ElysiumSwapCard initialToken={token} />
        <div className="mt-3 flex justify-center"><AddElysiumButton /></div>
      </div>
    </div>
  );
}

export default function ElysiumSwapPage() {
  return <Suspense fallback={null}><Inner /></Suspense>;
}
