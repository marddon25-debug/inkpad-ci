"use client";
import { useState } from "react";
import { BridgeAny } from "./BridgeAny";
import { BridgeOut } from "./BridgeOut";
import { UnfinishedBuy } from "./UnfinishedBuy";
import { LearnMore } from "@/components/LearnMore";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";

/** The bridge, in and out of Starknet: STARKPad's Bridge tab. */
export function BridgeTab({ onDone, chains, brand = "STARKPad" }: { onDone?: () => void; chains: number | string; brand?: string }) {
  // One bridge form with a network picker on BOTH sides (Starknet on one of them). Picking a
  // network on the Starknet side, Starknet on the other, or ⇅ flips the direction and carries
  // the other network across.
  const [dir, setDir] = useState<"in" | "out">("in");
  const [other, setOther] = useState<string | undefined>(undefined);
  // The way out reaches fewer networks than the way in, so its tile counts its own list (the same cached
  // request BridgeOut makes) instead of repeating the inbound figure. Unknown until it loads = "-".
  const outNets = usePoll<{ networks: unknown[] }>(dir === "out" ? withBase("/api/starknet/bridge?out=1") : null, { every: 600_000, persist: true });
  const outCount = outNets.data?.networks?.length;
  const flip = (to: "in" | "out") => (chain?: string) => {
    setOther(chain);
    setDir(to);
  };
  return (
    <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,28rem)_minmax(0,1fr)] lg:justify-center">
      <div className="min-w-0">
        <UnfinishedBuy />
        {dir === "in" ? <BridgeAny key={`in:${other ?? ""}`} initialChain={other} onFlip={flip("out")} onDone={onDone} /> : <BridgeOut key={`out:${other ?? ""}`} initialNet={other} onFlip={flip("in")} onDone={onDone} />}
      </div>
      <aside className="hidden max-w-md space-y-5 pt-2 text-sm lg:block">
        <div>
          <p className="font-display text-lg font-semibold">{dir === "in" ? "Any token, any chain, into Starknet" : "Out of Starknet, to any chain"}</p>
          <p className="mt-1 text-[13px] text-mut">Every route is quoted live and each fee is shown before you sign. <LearnMore to="bridge" /></p>
        </div>
        <dl className="grid grid-cols-3 gap-2 text-center">
          {[["Typical time", "1-5 min"], ["Networks", dir === "in" ? String(chains) : outCount ? String(outCount) : "-"], ["Gas on arrival", dir === "in" ? "optional" : "-"]].map(([k, v]) => (
            <div key={k} className="rounded-xl border border-white/[0.07] px-2 py-2.5">
              <dt className="text-[10px] uppercase tracking-wide text-mut">{k}</dt>
              <dd className="num mt-0.5 font-semibold">{v}</dd>
            </div>
          ))}
        </dl>
      </aside>
    </div>
  );
}
