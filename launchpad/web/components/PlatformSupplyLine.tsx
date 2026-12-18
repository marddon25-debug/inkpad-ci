"use client";
// CREATE PAGE: the platform's share of the supply, read from the contract this launch goes through,
// before signing (pad v3.2's PlatformSupply, the V2Launcher, or ArcV4Launcher: `platformSupplyBps()`).
// A curve launch's cut is held by the pad until graduation, then released to the platform. A contract
// without it (live pad v3 / v3.1, older launchers) keeps the previous line.
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { arcNewLaunchLauncherFor, getChain, v2LauncherFor } from "@/lib/chains";
import { launcherPlatformSupplyBps, padPlatformSupplyBps } from "@/lib/client/feeRouter";
import { platformSupplyDisclosure } from "@/lib/feeRouter";

export function PlatformSupplyLine({ chainKey, mode, arcV4 }: { chainKey: string; mode: string; arcV4?: boolean }) {
  const [bps, setBps] = useState<{ key: string; v: number | null } | null>(null);
  const key = `${chainKey}:${mode}:${arcV4 ? 1 : 0}`;
  useEffect(() => {
    let live = true;
    const cfg = getChain(chainKey);
    if (cfg.kind === "move" || mode === "DLMM") return;
    const p = arcV4 && mode === "V3LP"
      ? launcherPlatformSupplyBps(cfg.chainId, arcNewLaunchLauncherFor(cfg))
      : mode === "V2PAIR"
        ? launcherPlatformSupplyBps(cfg.chainId, v2LauncherFor(cfg))
        : padPlatformSupplyBps(cfg.chainId, (cfg.contracts.launchpad || null) as Address | null);
    p.then((v) => { if (live) setBps({ key, v }); }).catch(() => { if (live) setBps({ key, v: null }); });
    return () => { live = false; };
  }, [chainKey, mode, arcV4, key]);
  const v =bps && bps.key === key ? bps.v : null;
  // (unknown or not in this contract yet: nothing - a "coming soon" line was noise on the launch form)
  if (v === null) return null;
  return <p className="px-1 text-[11px] text-mut">{platformSupplyDisclosure(v, mode === "CURVE")}</p>;
}
