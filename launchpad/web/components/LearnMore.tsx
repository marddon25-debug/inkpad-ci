"use client";
import Link from "next/link";
import clsx from "clsx";
import { useStarkpadActive } from "@/components/starknet/StarkpadTheme";

/** Whitepaper sections other pages deep-link to (app/(site)/whitepaper, lib/whitepaper.ts). */
export type WhitepaperAnchor =
  | "fees" | "app-fee" | "launch-fees" | "curve" | "graduation" | "onchain-fee" | "tax" | "anti-snipe"
  | "lp-fees" | "bridge" | "kyc" | "starknet" | "move" | "near" | "stellar" | "tron"
  | "launches" | "direct-pool" | "pairing" | "bundles" | "supply-aside" | "dlmm" | "fees-evm-live" | "dao"
  | "locking" | "takeover" | "networks" | "risks" | "contracts";

/** The whitepaper's path on this site: STARKPad keeps its own copy under /starknet (starkpad.fun
 *  only serves STARKPad paths); UniPad and UniPad share /whitepaper. */
export function useWhitepaperHref(anchor?: WhitepaperAnchor): string {
  const stark = useStarkpadActive();
  return `${stark ? "/starknet/whitepaper" : "/whitepaper"}${anchor ? `#${anchor}` : ""}`;
}

/** "Learn more": the one link that replaces an explainer paragraph. */
export function LearnMore({ to, className, children = "Learn more" }: { to?: WhitepaperAnchor; className?: string; children?: React.ReactNode }) {
  const href = useWhitepaperHref(to);
  return (
    <Link href={href} className={clsx("whitespace-nowrap text-acc underline-offset-2 hover:underline", className)}>
      {children}
    </Link>
  );
}
