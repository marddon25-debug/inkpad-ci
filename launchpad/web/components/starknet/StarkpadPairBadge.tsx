"use client";
// "STARKPad paired" badge: a launch whose pool quote is the configured $STARKPAD pair token (lib/starknet/starkpadPair.ts,
// exact on-chain address). Renders nothing while NEXT_PUBLIC_STARKPAD_PAIR is off or no pair address is set, so it can
// sit on cards and token pages now (hooks listed in docs/STARKPAD_LAUNCHER_PLAN.md section 6) without showing anything.
import clsx from "clsx";
import { PAIR_FREE_ON, isPairToken } from "@/lib/starknet/starkpadPair";

export function StarkpadPairBadge({ quote, className }: { quote: string | null | undefined; className?: string }) {
  if (!isPairToken(quote)) return null;
  return (
    <span className={clsx("inline-flex items-center rounded-full border border-[#EC796B]/40 bg-[#EC796B]/10 px-2 py-0.5 text-[10.5px] font-semibold text-[#EC796B]", className)}
      title={PAIR_FREE_ON ? "Paired with $STARKPAD: no STARKPad fees on this token" : "Paired with $STARKPAD"} data-starkpad-paired>
      STARKPad paired
    </span>
  );
}
