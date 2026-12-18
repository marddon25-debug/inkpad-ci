import { getAddress, isAddress } from "viem";

// Owner-signed registry of Arc contract addresses the owner deploys at runtime from /owner:
//   arc-bundle-router  ArcBundleBuyRouter — one-tx buy + disperse (the router signs as the buyer)
//   arc-bundle-funder  ArcBundleFunder    — one tx pays the fee and funds every bundle wallet; each
//                                           wallet then signs its OWN buy (each is the real buyer)
//   arc-bundle-swap    ArcBundleSwapRouter  — the same for ANY Arc token (other launchpads') via KyberSwap
//   arc-bundle-trader  ArcBundleTradeRouter — ONE tx buys or sells for every bundle wallet from its OWN
//                                           funds (each wallet signs its order; one swap, pro-rata payout)
//   arc-uni-router     UniRouter            — UniPad's own swap router behind the one-tap trade bar
//   arc-unipool-hook   UniPoolHook          — UniPad's own v4 pools with settable LP / platform / owner fees
//   arc-unibook        UniBook              — shared, self-running order books on those pools
//   arc-pair-launcher  ArcV4LauncherPair    — Arc launches paired with a Uni stock (lib/client/arcPairDeploy.ts)
//   arc-pair-buyer     PairBuyIntentFactory — one-signature USDC buys of those tokens (lib/client/pairBuyerDeploy.ts)
// Pure core: the message both the browser signs and the server verifies, restated nowhere else so a
// signature binds exactly the contract kind + address + time.

export const ARC_CONTRACT_KINDS = ["arc-bundle-router", "arc-bundle-funder", "arc-bundle-trader", "arc-bundle-swap", "arc-uni-router", "arc-unipool-hook", "arc-unibook", "arc-pair-launcher", "arc-pair-buyer", "arc-clean-launcher"] as const;
export type ArcContractKind = (typeof ARC_CONTRACT_KINDS)[number];
export const isArcContractKind = (k: unknown): k is ArcContractKind => typeof k === "string" && (ARC_CONTRACT_KINDS as readonly string[]).includes(k);

export interface ArcContractWrite {
  address: string;
  /** unix ms when the wallet signed. */
  at: number;
  /** Defaults to the router, so signatures made before the funder existed still verify. */
  kind?: ArcContractKind;
}

/** The exact text the platform owner signs to register a deployed Arc contract address. */
export function arcContractMessage(w: ArcContractWrite): string {
  return [
    "UniPad Arc contract registration",
    `contract: ${w.kind ?? "arc-bundle-router"}`,
    `address: ${getAddress(w.address)}`,
    `at: ${w.at}`,
  ].join("\n");
}

/** A 0x address or "" (unset). Used by the config reader to decide whether a path is live. */
export function normAddr(raw: unknown): string {
  if (typeof raw !== "string" || !isAddress(raw)) return "";
  try { return getAddress(raw); } catch { return ""; }
}
