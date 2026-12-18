"use client";
// The owner's signature that opens the owner-only copytrade pages (/copytrade/traders, /copytrade/picks):
// signed once, kept in this tab's sessionStorage until TRADERS_SIG_TTL_MS runs out, so the pages and
// their refreshes share it. Holds nothing secret (a signature over a dated read-only message).
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { TRADERS_SIG_TTL_MS, tradersMessage } from "@/lib/copytrade/tradersAuth";

export interface OwnerSig { owner: string; signature: string; at: number }
const KEY = "unipad:copytrade:owner-sig";

export function loadOwnerSig(owner: string | undefined): OwnerSig | null {
  if (!owner) return null;
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY) || "null") as OwnerSig | null;
    if (!s || s.owner.toLowerCase() !== owner.toLowerCase() || Date.now() - s.at > TRADERS_SIG_TTL_MS - 60_000) return null;
    return s;
  } catch { return null; }
}

export async function signOwner(owner: `0x${string}`): Promise<OwnerSig> {
  const at = Date.now();
  const signature = await signMessage(wagmiConfig, { account: owner, message: tradersMessage(at) });
  const s = { owner, signature, at };
  try { sessionStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage off: sign each visit */ }
  return s;
}
