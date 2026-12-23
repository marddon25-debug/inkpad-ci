// What the wallet that launched a token works with: which tokens are its own, and which tools work on each of them.
import type { TokenSummary } from "@/components/TokenCard";
import { inkCoinName } from "./coins";
import type { SolidName } from "./motion/solid";
import { INKPAD, inkTokenHref } from "./site";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/, NONE = /^0x0{40}$/;
/** What the Bundler's desk can load: launched here, on a pool of its own, paired with ETH. */
export const bundleable = (t: Pick<TokenSummary, "mode" | "graduated" | "quoteSymbol">): boolean => (t.mode !== "CURVE" || t.graduated === true) && inkCoinName(t.quoteSymbol) === "ETH";
/** The tokens this wallet launched, newest first. */
export const launchedBy = <T extends Pick<TokenSummary, "creator" | "createdAt">>(tokens: readonly T[], who: string): T[] =>
  tokens.filter((t) => (t.creator ?? "").toLowerCase() === who.toLowerCase()).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
/** A launch that shares its creator tax has a contract of its own that holds it. */
export const hasVault = (t: Pick<TokenSummary, "vault">): boolean => ADDRESS.test(t.vault ?? "") && !NONE.test(t.vault ?? "");

/** The tools that work on one token. `on`: what this build has switched on. */
export function toolsOn(t: Pick<TokenSummary, "address" | "mode" | "graduated" | "quoteSymbol" | "taxBps" | "vault">, on: { sender: boolean; burner: boolean }): { name: string; href: string; icon: SolidName }[] {
  const page = inkTokenHref(t.address), h = INKPAD.home;
  if (!page) return [];
  return [
    ...(bundleable(t) ? [{ name: "Bundler", href: `${h}/bundle?token=${t.address}`, icon: "stack" as const }] : []),
    ...(on.sender ? [{ name: "Multisender", href: `${h}/airdrop?token=${t.address}`, icon: "plane" as const }] : []),
    ...(t.taxBps > 0 ? [{ name: "Creator tax", href: `${page}#creator-tax`, icon: "wallet" as const }] : []),
    ...(on.burner && hasVault(t) ? [{ name: "Buyback and burn", href: `${page}#buyback`, icon: "flame" as const }] : []),
  ];
}
