"use client";
// Owner: put the cross-chain factory (UniWarpFactory) on Arc, Robinhood Chain and BNB Chain. It is ownerless and lands
// at the same address on every chain (deterministic CREATE2 deployer), which is what lets each chain's route find the
// others. Once it is on a chain, any Arc launch can turn that chain on from its token page.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { useToast } from "@/components/Toast";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { WARP_CHAINS, deployFactory } from "@/lib/client/uniWarp";
import { UNIWARP_FACTORY } from "@/lib/generated/uniWarp";
import { getBytecode } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";

export function OwnerWarpPanel() {
  const { address } = useAccount();
  const toast = useToast();
  const [live, setLive] = useState<Record<number, boolean | null>>({});
  const [busy, setBusy] = useState(0);

  const load = useCallback(() => {
    for (const c of WARP_CHAINS) {
      getBytecode(wagmiConfig, { chainId: c.chainId, address: UNIWARP_FACTORY })
        .then((b) => setLive((x) => ({ ...x, [c.chainId]: !!b && b !== "0x" })))
        .catch(() => setLive((x) => ({ ...x, [c.chainId]: null })));
    }
  }, []);
  useEffect(load, [load]);

  async function deploy(chainId: number) {
    if (!address) return;
    setBusy(chainId);
    try {
      await deployFactory(chainId, address);
      toast({ kind: "ok", text: "Cross-chain factory deployed" });
      load();
    } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(0); }
  }

  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between">
        <h2 className="font-display font-bold">Cross-chain factory</h2>
        <a href={`https://arc.etherscan.io/address/${UNIWARP_FACTORY}`} target="_blank" rel="noreferrer" className="font-mono text-[11px] text-mut hover:text-fg">{UNIWARP_FACTORY.slice(0, 8)}…{UNIWARP_FACTORY.slice(-6)}</a>
      </div>
      <p className="hint">
        One deploy per chain, same address everywhere, no owner. It lets every Arc launch turn on Robinhood Chain and BNB
        Chain (Hyperlane Warp Routes: locked 1:1 on Arc, minted on arrival). Needs gas on each chain (USDC / ETH / BNB, ~1.5M gas).
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        {WARP_CHAINS.map((c) => (
          <div key={c.chainId} className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-black/20 p-3">
            <span className="text-sm">{c.name}</span>
            {live[c.chainId] ? (
              <span className="text-[12px] text-up">deployed ✓</span>
            ) : (
              <button type="button" disabled={!address || busy !== 0 || live[c.chainId] === undefined} onClick={() => void deploy(c.chainId)} className="btn-primary btn-sm disabled:opacity-40">
                {busy === c.chainId ? "Deploying…" : live[c.chainId] === null ? "Retry" : "Deploy"}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
