"use client";
// "Other chains" panel (CircleChainsPanel), the ELYSIUM entry. Circle's CCTP and Hyperlane don't reach Elysium (Kinetiq's
// Hyperliquid L2), so an Arc token gets there in two legs (lib/multichain/elysium.ts):
//   1. Arc <-> HyperEVM: the token's UniWarpHub route, HyperEVM as an outside member (UniWarpMember), over Hyperlane;
//   2. HyperEVM <-> Elysium: Elysium's canonical Orbit token bridge.
// Hidden until Elysium mainnet is published (its chain id + bridge contracts filled in ELYSIUM.mainnet) and
// NEXT_PUBLIC_MULTICHAIN_ELYSIUM=1; then it shows for tokens whose route has a HyperEVM member.
import { useEffect, useState } from "react";
import { getAddress, type Address } from "viem";
import { canonicalRoute, hubOf, routesForHomeToken } from "@/lib/client/multichain";
import { HYPEREVM_DOMAIN } from "@/lib/multichain/core";
import { ELYSIUM, elysiumReady } from "@/lib/multichain/elysium";
import { ElysiumExitWait } from "@/components/bridge/ElysiumExitWait";

const ARC = 5042;

export function ElysiumChainRow({ token, symbol, creator }: { token: string; symbol: string; creator?: string | null }) {
  const [onHyper, setOnHyper] = useState<boolean | null>(null);
  const t = getAddress(token);
  const net = ELYSIUM.mainnet;
  const ready = elysiumReady(net);

  useEffect(() => {
    if (!ready || !hubOf(ARC)) return;
    let live = true;
    routesForHomeToken(ARC, t as Address, creator)
      .then((found) => { if (live) setOnHyper(!!canonicalRoute(found, ARC, t, creator).route?.spec.ext.some((m) => m.domain === HYPEREVM_DOMAIN)); })
      .catch(() => { if (live) setOnHyper(null); });
    return () => { live = false; };
  }, [t, creator, ready]);

  if (!ready || !onHyper) return null;
  return (
    <div className="space-y-2 rounded-xl border border-white/[0.08] p-3" data-testid="elysium-chain-row">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13px] font-semibold">Elysium</div>
        <span className="text-[11px] text-mut">via HyperEVM</span>
      </div>
      <p className="hint">
        {symbol} goes to Elysium in two steps: from Arc to HyperEVM over Hyperlane (locked on Arc, the same amount arrives), then into
        Elysium through its own bridge (a few minutes). Coming back out of Elysium waits out Elysium&apos;s own challenge period
        {" "}(<ElysiumExitWait /> right now) before it can be claimed on HyperEVM, then returns to Arc over Hyperlane in
        minutes. Gas on HyperEVM and Elysium is HYPE.
      </p>
    </div>
  );
}
