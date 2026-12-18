"use client";
// Who referred this visitor, for OTC fills (the referrer gets 20% of UniPad's fee on chain, in the
// same transaction). ?ref=<EVM address> is the app-wide first-touch referral (lib/client/referral.ts);
// a Solana address in ?ref is kept here, first touch too. Never the buyer themself (the escrows
// ignore that as well).
import { getRef } from "@/lib/client/referral";
import { isSolAddress } from "@/lib/otc/b58";

const SOL_KEY = "unipad.otc.ref.sol";

export function captureOtcRef(): void {
  try {
    const r = new URLSearchParams(window.location.search).get("ref");
    if (r && isSolAddress(r) && !localStorage.getItem(SOL_KEY)) localStorage.setItem(SOL_KEY, r);
  } catch { /* storage blocked: no referral */ }
}

export function otcReferrer(family: "evm" | "solana", buyer: string | null): string | undefined {
  let r = "";
  try { r = family === "evm" ? getRef() : localStorage.getItem(SOL_KEY) || ""; } catch { /* none */ }
  if (!r || (buyer && r.toLowerCase() === buyer.toLowerCase())) return undefined;
  return r;
}
