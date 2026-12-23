"use client";
// Which tax the holders of a token share in. Of a sale's tax they get their part by themselves; of a buy's tax only once the creator
// has said so, with one call to the rewards contract. It is the last step of a launch that shares its tax, and stays on his
// token's page as a button until it is done.
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import type { Address } from "viem";
import { inkShareBuys, inkVault, inkVaultOf, type InkVault } from "@/lib/inkpad/taxes";
import { inkChain } from "./inkChain";
import { InkPressNote } from "./InkPressNote";
import { useInkPress } from "./useInkPress";

/** `ask`: the wallet is asked at once, as the next step of the launch. */
export function InkShareBuys({ r, ask = false, onDone }: { r: InkVault; ask?: boolean; onDone?: () => void }) {
  const p = useInkPress(), asked = useRef(false);
  const mine = !!p.me && p.me.toLowerCase() === r.creator.toLowerCase(), on = r.buysToo || !!p.done;
  const share = (more = false) => p.press("share", async (me, tell) => ({ hash: (await inkShareBuys(me, r, tell)).hash, text: "" }), more).then((ok) => { if (ok) onDone?.(); });
  useEffect(() => {
    if (!ask || !mine || !r.canShareBuys || asked.current) return;
    asked.current = true;
    void share(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- (asked once)
  }, [ask, mine, r.canShareBuys]);
  return (
    <div className="space-y-2.5" data-ink-share-buys={on ? "on" : "off"}>
      <p className="text-[12.5px] text-fg/90">Holders share the tax of {on ? "buys and sells" : "sells only"}.</p>
      {mine && r.canShareBuys && !on ? <button type="button" disabled={!!p.busy} onClick={() => void share()} className="btn-ghost min-h-[44px] !px-5 !text-[13px]" data-ink-share-buys-go>{p.busy ? p.says : "Share the tax of buys too"}</button> : null}
      <InkPressNote p={{ ...p, done: null }} />
    </div>
  );
}

/** The same for a launch that has just landed. */
export function InkLaunchedShare({ token, ask }: { token: Address; ask: boolean }) {
  const cfg = inkChain(), { address } = useAccount();
  const [r, setR] = useState<InkVault | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const vault = cfg ? await inkVaultOf(cfg, token) : null;
      for (let i = 0; cfg && vault && live && i < 10; i++) {
        const now = await inkVault(cfg, vault).catch(() => null);
        if (now) { if (live) setR(now); return; }
        await new Promise((f) => setTimeout(f, 1_000));
      }
    })();
    return () => { live = false; };
  }, [cfg, token]);
  return r && address && r.holdersBps > 0 ? <InkShareBuys r={r} ask={ask} /> : null;
}
