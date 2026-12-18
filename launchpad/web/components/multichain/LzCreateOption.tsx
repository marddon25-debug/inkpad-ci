"use client";
// /create: "LayerZero" beside the Hyperlane chains picker. The new token launches on its home chain as usual; the creator's
// token page (LzPanel) then opens with these chains picked and walks them through the ownerless UniLzFactory. One bridge
// per token: this option is off while the Hyperlane chains above are on, and the token page refuses LayerZero for a token
// that already moves over Hyperlane. Hidden unless NEXT_PUBLIC_MULTICHAIN_LZ is on.
//
// Hook-up in app/(site)/create/page.tsx (3 lines):
//   import { LzCreateOption, commitLzChoice } from "@/components/multichain/LzCreateOption";
//   {cfg.key === "arc-mainnet" && !isMove && <LzCreateOption hyperlaneOn={chainsChoice.on} />}      (after the 01b section)
//   if (launchedToken) commitLzChoice(launchedToken, chainsChoice.on);                                (after savePendingCircle)
import { useEffect, useState } from "react";
import { LZ_CHAINS } from "@/lib/multichain/lzChains";
import { lzEnabled } from "@/lib/multichain/lz";
import { saveLzPending } from "@/components/multichain/LzPanel";

// the choice lives here between the form and the launch (one create page per tab)
let choice: { on: boolean; chains: number[] } = { on: false, chains: [] };

/** After a successful launch: hand the choice to the token page (unless Hyperlane was picked: never both). */
export function commitLzChoice(token: string, hyperlaneOn: boolean) {
  if (!lzEnabled() || hyperlaneOn || !choice.on || !choice.chains.length) return;
  saveLzPending(token, choice.chains);
  choice = { on: false, chains: [] };
}

export function LzCreateOption({ hyperlaneOn, homeChainId = 5042 }: { hyperlaneOn: boolean; homeChainId?: number }) {
  const offered = LZ_CHAINS.filter((c) => c.live && c.chainId !== homeChainId);
  const [on, setOn] = useState(false);
  const [pick, setPick] = useState<Record<number, boolean>>(Object.fromEntries(offered.map((c) => [c.chainId, true])));
  useEffect(() => {
    choice = { on: on && !hyperlaneOn, chains: Object.entries(pick).filter(([, v]) => v).map(([k]) => Number(k)) };
  }, [on, pick, hyperlaneOn]);
  if (!lzEnabled() || !LZ_CHAINS.some((c) => c.live && c.chainId === homeChainId)) return null;
  return (
    <section className="space-y-2" aria-label="LayerZero chains">
      <label className="flex items-start gap-2 text-[13px]">
        <input type="checkbox" checked={on && !hyperlaneOn} disabled={hyperlaneOn} onChange={(e) => setOn(e.target.checked)} className="mt-0.5" />
        <span>
          Also on other chains over LayerZero.{" "}
          <span className="text-mut">
            {hyperlaneOn
              ? "Turn off the Hyperlane chains above to use LayerZero: one bridge per token."
              : "Locked on Arc, minted 1:1 on each chain; verified by LayerZero Labs + Twinstake, and nobody can change it once set up. You turn each chain on from the token page right after launch (a few cents of gas each)."}
          </span>
        </span>
      </label>
      {on && !hyperlaneOn && (
        <div className="flex flex-wrap gap-3 pl-6 text-[13px]">
          {offered.map((c) => (
            <label key={c.chainId} className="flex items-center gap-1">
              <input type="checkbox" checked={!!pick[c.chainId]} onChange={(e) => setPick({ ...pick, [c.chainId]: e.target.checked })} />
              {c.name}
            </label>
          ))}
        </div>
      )}
    </section>
  );
}
