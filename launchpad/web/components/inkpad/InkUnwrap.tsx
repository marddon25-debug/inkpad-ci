"use client";
// ETH that is the wallet's and not in its balance yet: what a launch set aside and did not use, a creator's tax, rewards
// (lib/inkpad/bringEth.ts). How much, and one button. To the person it is ETH, and that is what it is called.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { fmtWei } from "@/lib/format";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { inkBringEth, inkEthLeft } from "@/lib/inkpad/bringEth";
import { inkUnwrapAmount } from "@/lib/inkpad/unwrap";
import { InkPressNote } from "./InkPressNote";
import { useInkPress } from "./useInkPress";

/** `held`: how much of it the wallet has. `again`: read it once more. */
export function InkUnwrap({ held, again }: { held: bigint; again: () => void }) {
  const p = useInkPress(), [gone, setGone] = useState<bigint | null>(null), last = useRef(held);
  last.current = held;
  const amount = held === gone ? 0n : inkUnwrapAmount(held); // (`gone`: collected; a page that reads it now and then still shows the old amount for a while)
  const go = async () => {
    await p.press("unwrap", async (me, tell) => {
      const now = await inkEthLeft(me); // (what the page showed may be spent by now: a launch that has just landed took it)
      if (now <= 0n) throw new Error("Nothing is waiting any more.");
      const { hash } = await inkBringEth(me, now, tell);
      setGone(last.current);
      return { hash, text: `${fmtWei(now, 18)} ETH is in your balance now.` };
    });
    again();
  };
  return (<>
    {amount > 0n ? (
      <div className="ink-wrapped" data-ink-unwrap>
        <span className="min-w-0 text-left text-mut"><span className="num font-semibold text-fg" data-ink-unwrap-held>{fmtWei(amount, 18)}</span> ETH to collect</span>
        <button type="button" disabled={p.busy !== ""} onClick={() => void go()} data-ink-unwrap-go>{p.busy ? p.says : "Collect"}</button>
      </div>
    ) : null}
    <InkPressNote p={p} />
  </>);
}

/** How much of it `who` has, for a page that does not read it anyway. `look`: any number that changes when something was paid out. */
export function useInkEthLeft(who: Address | undefined, look = 0): { left: bigint; again: () => void } {
  const [has, setHas] = useState<{ of: string; left: bigint } | null>(null), turn = useRef(0), now = useRef(who);
  now.current = who; // (a press asks for it at its end, with the page of its beginning in hand: whose it is may be known only since then)
  const read = useCallback(async () => {
    const of = now.current, n = ++turn.current;
    if (!of) return;
    try { const left = await inkEthLeft(of); if (n === turn.current) setHas({ of, left }); } catch { /* no node answered: what was there stays */ }
  }, []);
  useEffect(() => { void read(); const stop = visiblePoll(read, 20_000); return () => { stop(); turn.current++; }; }, [read, who, look]);
  return { left: has && has.of === who ? has.left : 0n, again: () => void read() };
}
