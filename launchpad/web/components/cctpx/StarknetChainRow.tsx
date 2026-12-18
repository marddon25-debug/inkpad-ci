"use client";
// "Other chains" panel (CircleChainsPanel), the STARKNET entry. Circle's CCTP doesn't reach Starknet, so an Arc token goes
// there through its multi-chain route instead (UniWarpHub on Arc + a Hyperlane synthetic on Starknet: lib/multichain/
// starknet.ts). This row only puts Starknet in the same list; the work stays where it already lives:
//   - CREATOR (or the platform owner, e.g. $UNIPAD): "Go multichain → Starknet" hands a Starknet-only plan to the
//     multi-chain card (MultiChainPanel: Starknet wallet → the copy in one multicall, then the Arc route), paid from
//     their own wallets;
//   - HOLDERS, once the route is live: "Move to Starknet" / "Bring back to Arc" open the route's Starknet card.
// Hidden until Arc -> Starknet is proven on mainnet (starknetArcReady: UniPad's ISM set, Arc no longer refused).
import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { erc20Abi, getAddress, type Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { canonicalRoute, hubOf, routesForHomeToken } from "@/lib/client/multichain";
import { MC_PENDING_EVENT, savePending } from "@/lib/multichain/rollout";
import { PLATFORM_OWNER } from "@/lib/multichain/core";
import { STARKNET_SETUP_STRK, STARKNET_WARP, isStarknetDomain, starknetArcReady } from "@/lib/multichain/starknet";

const ARC = 5042;

/** Scroll to the route's Starknet card (MultiChainPanel renders it with this id). */
function openStarknetCard() {
  document.getElementById("mc-starknet")?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/** `standalone`: the Circle part of the panel has nothing to show, so this row brings its own card (and stays null for
 *  plain visitors of a token on no chain). */
export function StarknetChainRow({ token, symbol, creator, standalone = false }: { token: string; symbol: string; creator?: string | null; standalone?: boolean }) {
  const { address } = useAccount();
  const [onSn, setOnSn] = useState<boolean | null>(null);
  const [asked, setAsked] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const t = getAddress(token);
  const me = address?.toLowerCase();
  const manager = !!me && (me === creator?.toLowerCase() || me === PLATFORM_OWNER);

  useEffect(() => {
    if (!starknetArcReady() || !hubOf(ARC)) return;
    let live = true;
    // the plan is matched to the token's on-chain name (MultiChainPanel takePending)
    readContract(wagmiConfig, { chainId: ARC, address: t, abi: erc20Abi, functionName: "name" }).then((n) => { if (live) setName(n); }).catch(() => {});
    routesForHomeToken(ARC, t as Address, creator)
      .then((found) => { if (live) setOnSn(!!canonicalRoute(found, ARC, t, creator).route?.spec.ext.some((m) => isStarknetDomain(m.domain))); })
      .catch(() => { if (live) setOnSn(null); });
    return () => { live = false; };
  }, [t, creator]);

  if (!starknetArcReady() || onSn === null) return null;
  if (!onSn && (!manager || !name)) return null;

  function goStarknet() {
    if (!name) return;
    savePending({ net: "mainnet", home: ARC, evm: [STARKNET_WARP.mainnet.domain], poolUsd: {}, name, symbol, at: Date.now(), moveOnly: true });
    window.dispatchEvent(new Event(MC_PENDING_EVENT));
    setAsked(true);
    setTimeout(openStarknetCard, 400);
  }

  const row = (
    <div className="space-y-2 rounded-xl border border-white/[0.08] p-3" data-testid="starknet-chain-row">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13px] font-semibold">Starknet</div>
        <span className="text-[11px] text-mut">via Hyperlane</span>
      </div>
      {onSn ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={openStarknetCard} className="btn-primary btn-sm">Move to Starknet</button>
            <button type="button" onClick={openStarknetCard} className="btn-ghost btn-sm">Bring back to Arc</button>
          </div>
          <p className="hint">
            {symbol} is locked on Arc and the same amount arrives in your Starknet wallet (Argent or Braavos), in about 30 s. Coming back costs
            Hyperlane&apos;s flat fee on Starknet (≈10 STRK) and arrives on Arc in seconds.
          </p>
        </>
      ) : (
        <>
          <button type="button" onClick={goStarknet} disabled={asked} className="btn-primary btn-sm disabled:opacity-40">
            {asked ? "Continue in the chains card below" : `Go multichain → Starknet · ≈${STARKNET_SETUP_STRK} STRK + Arc gas`}
          </button>
          <p className="hint">
            Two signatures: your Starknet wallet (Argent or Braavos) creates {symbol}&apos;s Starknet copy, then your Arc wallet turns on the
            route. Ownerless on both sides; nobody can mint copies without tokens locked on Arc.
          </p>
        </>
      )}
    </div>
  );
  return standalone ? (
    <div className="card space-y-3 p-4">
      <h3 className="font-display text-[15px] font-bold">{symbol} on other chains</h3>
      {row}
    </div>
  ) : row;
}
