"use client";
import { Suspense, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import { BundleDashboard } from "@/components/bundle/BundleDashboard";
import Link from "next/link";
import clsx from "clsx";
import { ARC_ONLY, ELYSIUM_KEY, LAUNCH_EXTRA_KEYS, isExtraLaunchKey } from "@/lib/arcOnly";
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
import { CHAINS } from "@/lib/chains";
import { crossSiteUrl, isElyspadHost } from "@/lib/site";
import { withBase } from "@/lib/basePath";
const noSub = () => () => {};

// Sui desk (?chain=sui): client-only, so the Sui wallet SDKs never load on the Arc dashboard.
const SuiBundleDesk = dynamic(() => import("@/components/sui/SuiBundleDesk"), { ssr: false });

// Any other registered chain (?chain=robinhood|base-mainnet|bsc-mainnet|monad-mainnet|solana|starknet|aptos|ton): the
// adapter-driven page (lib/bundle/adapter.ts); its chain's SDK loads only when picked.
// a placeholder while the desk's chunk loads (Elysium's took seconds of blank page on a phone, 2026-11-03)
const DeskLoading = () => (
  <div className="mx-auto w-full max-w-[1440px] space-y-3 px-1" aria-busy="true" aria-label="Loading the bundler">
    <div className="glass h-28 animate-pulse" />
    <div className="glass h-64 animate-pulse" />
  </div>
);
const MultiChainBundle = dynamic(() => import("@/components/bundle/MultiChainBundle").then((m) => m.MultiChainBundle), { ssr: false, loading: DeskLoading });
const StarknetDesk = dynamic(() => import("@/components/bundle/StarknetDesk").then((m) => m.StarknetDesk), { ssr: false, loading: DeskLoading });
const ChainPicker = dynamic(() => import("@/components/bundle/MultiChainBundle").then((m) => m.ChainPicker), { ssr: false });

function Inner() {
  const sp = useSearchParams();
  // Arc-only launcher (lib/arcOnly.ts): the other chains' desks stay in the code but are not offered - except Elysium,
  // the launchpad's second chain, which bundles through its own router (lib/client/bundle/elysiumAdapter.ts).
  const asked = sp.get("chain");
  // the other site's tab opens that site (Elysium: elysium.unipad.club; Arc there: unipad.club)
  const here = useSyncExternalStore(noSub, () => window.location.hostname, () => "");
  // ElysPad's own domain opens on Elysium (it opened on Arc: "Bundle any Arc token" on elyspad, 2026-11-05)
  const home = isElyspadHost(here) ? ELYSIUM_KEY : "arc-mainnet";
  // NEXT_PUBLIC_LAUNCH_EXTRA (lib/arcOnly.ts): the extra launch chains (Robinhood Chain, BNB Chain) get a tab too, and
  // run the EVM desk (MultiChainBundle → lib/client/bundle/evmAdapter.ts). Switched off, this is the Arc + Elysium row.
  // NEXT_PUBLIC_STARKNET_TOOLS (lib/starknet/toolsFlag.ts): Starknet gets a tab too, on the multi-chain desk
  // (lib/client/bundle/starknetAdapter.ts). Off by default.
  const snTab = STARKNET_TOOLS && !isElyspadHost(here);
  const chain = ARC_ONLY ? (isExtraLaunchKey(asked) || (STARKNET_TOOLS && asked === "starknet") ? asked! : asked === ELYSIUM_KEY || (!asked && home === ELYSIUM_KEY) ? ELYSIUM_KEY : "arc-mainnet") : asked ?? home;
  const tabs: [string, string][] = [["arc-mainnet", "Arc"], [ELYSIUM_KEY, "Elysium"], ...LAUNCH_EXTRA_KEYS.filter((k) => !isElyspadHost(here) && CHAINS.some((c) => c.key === k)).map((k): [string, string] => [k, CHAINS.find((c) => c.key === k)!.label]), ...(snTab ? [["starknet", "Starknet"] as [string, string]] : [])];
  const token = sp.get("token") ?? undefined;
  const arcElysium = ARC_ONLY && (
    <div className="mx-auto flex w-full max-w-[1440px] gap-1.5 px-1" role="tablist" aria-label="Bundle network">
      {tabs.map(([k, label]) => (
        <Link key={k} role="tab" aria-selected={chain === k} href={(here && crossSiteUrl(k, here, withBase("/bundle"))) || (k === "arc-mainnet" ? (home === ELYSIUM_KEY ? "/bundle?chain=arc-mainnet" : "/bundle") : `/bundle?chain=${k}`)}
          className={clsx("rounded-full border px-3 py-1 text-sm", chain === k ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>{label}</Link>
      ))}
    </div>
  );
  // Elysium runs Arc's own dashboard (owner 2026-11-03: "same template, same sizing and everything"), on its engine
  if (chain === ELYSIUM_KEY && ARC_ONLY) return <div className="space-y-3">{arcElysium}<BundleDashboard key={ELYSIUM_KEY} chain={ELYSIUM_KEY} initialToken={token} /></div>;
  if (ARC_ONLY && isExtraLaunchKey(chain)) return <div className="space-y-3">{arcElysium}<MultiChainBundle key={chain} chain={chain} initialToken={token} /></div>;
  if (ARC_ONLY && STARKNET_TOOLS && chain === "starknet") return <div className="space-y-3">{arcElysium}<StarknetDesk initialToken={token} /></div>;
  if (chain === "sui") return <SuiBundleDesk initialMarket={token} />;
  if (chain !== "arc-mainnet" && chain !== "arc") return <MultiChainBundle chain={chain} initialToken={token} />;
  return (
    <div className="space-y-3">
      {!ARC_ONLY && <div className="mx-auto w-full max-w-[1440px] px-1"><ChainPicker chain="arc-mainnet" token={token} /></div>}
      {arcElysium}
      <BundleDashboard initialToken={token} />
    </div>
  );
}

// Suspense boundary: useSearchParams in a statically-rendered route otherwise fails the build
// with the CSR-bailout error. The dashboard is client-only (wallet + local keys) anyway.
export default function BundlePage() {
  return (
    <Suspense fallback={null}>
      <Inner />
    </Suspense>
  );
}
