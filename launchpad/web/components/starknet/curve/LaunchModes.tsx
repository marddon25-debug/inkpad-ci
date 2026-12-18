"use client";
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import { CurveLaunch, type CurveBoardData } from "./CurveLaunch";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";

type Mode = "direct" | "curve";
const KEY = "starkpad:launch-mode";

/**
 * The Launch tab's two modes. Simple (the bonding curve, like pump.fun) is the default for first-timers; Pro (a direct
 * Ekubo pool: cap, pair and fees picked yourself) is one tap away and remembered once picked.
 * The switch renders from the first paint (it no longer waits for the curve board), so nothing below it jumps; if the
 * curve contract turns out not to be live, Simple is disabled and Pro shows.
 */
export function LaunchModes({ direct, onLaunched }: { direct: ReactNode; onLaunched?: () => void }) {
  const [mode, setMode] = useState<Mode>("curve");
  useEffect(() => {
    try {
      // #launch-curve deep-links straight to the Simple mode
      if (window.location.hash === "#launch-curve") return setMode("curve");
      const m = localStorage.getItem(KEY);
      if (m === "curve" || m === "direct") setMode(m);
    } catch { /* private mode */ }
  }, []);
  const q = usePoll<CurveBoardData>(withBase("/api/starknet/curve?board=1"), { every: 120_000 });
  // unknown (still loading) counts as live: the curve form handles a pad that isn't on chain yet itself
  const notLive = !!q.data && !q.data.live;
  const shown: Mode = notLive ? "direct" : mode;
  const pick = (m: Mode) => { setMode(m); try { localStorage.setItem(KEY, m); } catch { /* private mode */ } };
  return (
    <div>
      <div className="mb-4 grid min-h-[56px] grid-cols-2 gap-1 rounded-xl border border-white/[0.07] p-1" role="tablist" aria-label="Launch mode">
        {([["curve", "Simple (bonding curve)", notLive ? "Opens soon" : "Like pump.fun: price rises as people buy"], ["direct", "Pro (direct pool)", "Pick cap, pair and fees yourself"]] as const).map(([k, label, hint]) => (
          <button key={k} type="button" role="tab" aria-selected={shown === k} disabled={k === "curve" && notLive} onClick={() => pick(k)}
            className={clsx("min-w-0 rounded-lg px-3 py-2 text-left transition disabled:opacity-50", shown === k ? "bg-[#EC796B]/15" : "hover:bg-white/[0.03]")}>
            <span className={clsx("block text-[13px] font-bold leading-tight sm:text-sm", shown === k ? "text-[#EC796B]" : "text-fg")}>{label}</span>
            <span className="block text-[11px] leading-snug text-mut">{hint}</span>
          </button>
        ))}
      </div>
      {shown === "direct" ? direct : <CurveLaunch onLaunched={onLaunched} />}
    </div>
  );
}
