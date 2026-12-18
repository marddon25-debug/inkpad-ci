"use client";
import { useEffect, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { withBase } from "@/lib/basePath";
import type { LaunchpadChain } from "@/lib/chains";

/** USD per SUI/APT for a Move MAINNET launchpad (null on test networks, where coins have no
 *  price, and until the first answer). `live: false` = a fallback figure the page must flag. */
export function useMoveUsd(cfg: Pick<LaunchpadChain, "key" | "move">): { usd: number; live: boolean } | null {
  const mainnet = cfg.move?.network === "mainnet";
  const [price, setPrice] = useState<{ usd: number; live: boolean } | null>(null);
  useEffect(() => {
    if (!mainnet) { setPrice(null); return; }
    let off = false;
    const read = () => fetch(withBase(`/api/move/price?chain=${encodeURIComponent(cfg.key)}`), { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (!off && Number(j?.usd) > 0) setPrice({ usd: Number(j.usd), live: !!j.live }); })
      .catch(() => {});
    read();
    const stop = visiblePoll(read, 60_000);
    return () => { off = true; stop(); };
  }, [cfg.key, mainnet]);
  return mainnet ? price : null;
}

/** "≈ $1,234" for a native amount, or "" when there is no price (test networks). */
export function usdText(native: number, price: { usd: number; live: boolean } | null): string {
  if (!price || !(price.usd > 0) || !Number.isFinite(native)) return "";
  const v = native * price.usd;
  const s = v >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 0 }) : v >= 1 ? v.toFixed(2) : v.toPrecision(2);
  return `≈ $${s}${price.live ? "" : " (last known price)"}`;
}

/** The one-line real-funds note every Move panel shows on mainnet. */
export function realFundsNote(cfg: Pick<LaunchpadChain, "move" | "nativeSymbol">): string {
  return cfg.move?.network === "mainnet"
    ? `Mainnet: this spends real ${cfg.nativeSymbol}. Transactions are final; check every amount before you confirm in your wallet.`
    : "";
}
