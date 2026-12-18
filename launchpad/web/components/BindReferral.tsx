"use client";
import { useEffect } from "react";
import { useAccount } from "wagmi";
import { bindReferrer } from "@/lib/client/referral";

/**
 * Binds the connected wallet to its first-touch referrer, once, when a referred visitor connects.
 * Mounted app-wide in the site layout - NOT in any trade panel - so trades can be attributed
 * on-chain without the panels ever knowing about referrals. A no-op unless a ?ref= link was
 * followed; see lib/client/referral.bindReferrer for the one-signature/first-touch behavior.
 */
export function BindReferral() {
  const { address, isConnected } = useAccount();
  useEffect(() => {
    if (isConnected && address) void bindReferrer(address);
  }, [isConnected, address]);
  return null;
}
