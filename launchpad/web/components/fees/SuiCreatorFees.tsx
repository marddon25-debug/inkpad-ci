"use client";
// Sui token pages: mounted INSIDE SuiTrade's wallet providers (it reads the connected account).
// Nothing ever waits on Sui (the creator share is paid inside every trade), so the card shows why,
// plus the lifetime creator share from the Market object's `creator_fees` counter.
import { useEffect, useMemo, useState } from "react";
import { useCurrentAccount } from "@mysten/dapp-kit";
import type { LaunchpadChain } from "@/lib/chains";
import { suiGraphql, type SuiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import { suiMarketRef, suiRewardsRoute, type RewardsRoute } from "@/lib/move/communityRewards";
import { useMoveUsd } from "@/components/move/useMoveUsd";
import { fromMoveMarket } from "@/lib/client/creatorFees/move";
import { CreatorFeesCard } from "./CreatorFeesCard";

type Obj = { object: { asMoveObject: { contents: { json: Record<string, unknown> } | null } | null } | null };

export function SuiCreatorFees({ cfg, lp, market, coinType, symbol }: { cfg: LaunchpadChain; lp: SuiLaunchpadConfig; market: string; coinType: string; symbol: string }) {
  const wallet = useCurrentAccount()?.address ?? "";
  const price = useMoveUsd(cfg);
  const [d, setD] = useState<{ creator: string; earnedRaw: string | null; route: RewardsRoute | null } | null>(null);
  useEffect(() => {
    if (!wallet) return;
    let off = false;
    (async () => {
      const o = await suiGraphql<Obj>(lp, "query($id:SuiAddress!){object(address:$id){asMoveObject{contents{json}}}}", { id: market });
      const j = o.object?.asMoveObject?.contents?.json ?? {};
      const cf = j.creator_fees;
      const route = await suiMarketRef(lp, market).then((r) => suiRewardsRoute(lp, r.market, coinType)).catch(() => null);
      if (!off) setD({ creator: String(j.creator ?? ""), earnedRaw: typeof cf === "string" || typeof cf === "number" ? String(cf) : null, route });
    })().catch(() => {});
    return () => { off = true; };
  }, [wallet, lp, market, coinType]);
  const view = useMemo(() => (d ? fromMoveMarket({
    vm: "sui", chain: cfg.key, token: market, symbol, creator: d.creator, route: d.route, earnedRaw: d.earnedRaw,
    nativeSymbol: cfg.nativeSymbol, nativeDecimals: lp.nativeDecimals, unitUsd: price && price.usd > 0 ? price.usd : null, wallet,
  }) : null), [d, cfg.key, cfg.nativeSymbol, market, symbol, lp.nativeDecimals, price, wallet]);
  return <div className="mt-3"><CreatorFeesCard view={view} /></div>;
}
