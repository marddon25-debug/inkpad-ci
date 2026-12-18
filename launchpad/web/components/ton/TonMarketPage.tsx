"use client";
import { TonProvider } from "@/components/ton/TonProvider";
import { TonMarket } from "@/components/ton/TonMarket";
import { tonLive, type TonConfig } from "@/lib/ton/core";

export function TonMarketPage({ cfg, curve }: { cfg: TonConfig; curve: string }) {
  if (!tonLive(cfg)) return <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">The UniPad TON pad is not live on {cfg.label} yet.</div>;
  return <TonProvider><TonMarket cfg={cfg} curve={curve} /></TonProvider>;
}
