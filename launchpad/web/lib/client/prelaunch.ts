"use client";
import { signMessage } from "wagmi/actions";
import { getAddress } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import type { PrelaunchView } from "@/lib/server/prelaunch";

export type { PrelaunchView };

export interface PrepareInput {
  chain: string;
  creator: string;
  name: string;
  symbol: string;
  description?: string;
  pitch?: string;
  sector?: string;
  socials?: Record<string, string>;
  logo?: string;
  launchAt: number; // unix seconds
  presaleId?: string | number; // on-chain PresaleVault id, if this prelaunch has an open presale
}

// Normalize EXACTLY as the server does before building the signed message, so the
// signature verifies (server re-normalizes idempotently).
function norm(input: PrepareInput) {
  return {
    ...input,
    creator: getAddress(input.creator),
    symbol: input.symbol.trim().slice(0, 32).toUpperCase(),
    launchAt: Math.floor(input.launchAt),
  };
}

async function post(body: any): Promise<any> {
  const r = await fetch(withBase("/api/prelaunch"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "request failed");
  return d;
}

/** Sign (proves address ownership) + register a prelaunch. */
export async function submitPrelaunch(input: PrepareInput): Promise<PrelaunchView> {
  const n = norm(input);
  const message = `0xvault.fun prelaunch\ncreator: ${n.creator}\nsymbol: ${n.symbol}\nlaunchAt: ${n.launchAt}`;
  const signature = await signMessage(wagmiConfig, { message });
  const d = await post({ action: "add", ...n, presaleId: input.presaleId, signature });
  return d.prelaunch;
}

/** "Notify me" - no signature, pure social proof. */
export async function followPrelaunch(id: string): Promise<number> {
  const d = await post({ action: "follow", id });
  return d.followers;
}

/** Creator marks a prelaunch launched + links the deployed token. The signature binds the
 *  token address so it can't be replayed to point the prelaunch at a different token. */
export async function launchPrelaunch(id: string, tokenAddress: string): Promise<PrelaunchView> {
  const token = getAddress(tokenAddress);
  const signature = await signMessage(wagmiConfig, { message: `0xvault.fun prelaunch launch\nid: ${id}\ntoken: ${token}` });
  const d = await post({ action: "launch", id, tokenAddress: token, signature });
  return d.prelaunch;
}

/** Creator cancels a prelaunch. */
export async function cancelPrelaunch(id: string): Promise<void> {
  const signature = await signMessage(wagmiConfig, { message: `0xvault.fun prelaunch cancel\nid: ${id}` });
  await post({ action: "cancel", id, signature });
}
