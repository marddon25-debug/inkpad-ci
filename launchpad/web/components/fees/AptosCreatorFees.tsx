"use client";
// Aptos token pages: mounted INSIDE AptosTrade's wallet provider. Nothing ever waits on Aptos (the
// creator share is paid inside every trade, `pay_fee`); the market keeps no lifetime counter, so
// earned to date prints "-".
import { useEffect, useMemo, useState } from "react";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import type { LaunchpadChain } from "@/lib/chains";
import { aptosMarket, type AptosLaunchpadConfig } from "@/lib/move/aptosLaunchpad";
import { aptosRewardsRoute, type RewardsRoute } from "@/lib/move/communityRewards";
import { fromMoveMarket } from "@/lib/client/creatorFees/move";
import { CreatorFeesCard } from "./CreatorFeesCard";

export function AptosCreatorFees({ cfg, lp, token, symbol }: { cfg: LaunchpadChain; lp: AptosLaunchpadConfig; token: string; symbol: string }) {
  const { account } = useWallet();
  const wallet = account?.address ? String(account.address) : "";
  const [d, setD] = useState<{ creator: string; route: RewardsRoute | null } | null>(null);
  useEffect(() => {
    if (!wallet) return;
    let off = false;
    (async () => {
      const m = await aptosMarket(lp, token);
      const route = await aptosRewardsRoute(lp, token).catch(() => null);
      if (!off) setD({ creator: m.creator, route });
    })().catch(() => {});
    return () => { off = true; };
  }, [wallet, lp, token]);
  const view = useMemo(() => (d ? fromMoveMarket({
    vm: "aptos", chain: cfg.key, token, symbol, creator: d.creator, route: d.route, earnedRaw: null,
    nativeSymbol: cfg.nativeSymbol, nativeDecimals: lp.nativeDecimals, unitUsd: null, wallet,
  }) : null), [d, cfg.key, cfg.nativeSymbol, token, symbol, lp.nativeDecimals, wallet]);
  return <div className="mt-3"><CreatorFeesCard view={view} /></div>;
}
