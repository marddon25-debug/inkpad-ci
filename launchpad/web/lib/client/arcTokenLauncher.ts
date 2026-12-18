"use client";
// Client-side: which Arc launcher (AS or Dyn) owns a token, with that launcher's own venue + hook (lib/arcLaunchers.ts).
import { type Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, arcLaunchersFor, getChain, type Deployment } from "@/lib/chains";
import { resolveArcTokenLauncher, type ArcLauncherRead, type ArcTokenLauncher } from "@/lib/arcLaunchers";

const read: ArcLauncherRead = (a) =>
  readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: a.address, abi: a.abi, functionName: a.functionName, args: a.args ?? [] });

/** The token's launcher/venue/hook, or null when no configured Arc launcher launched it. */
export async function arcTokenLauncher(token: string, cfg?: Deployment): Promise<ArcTokenLauncher | null> {
  // The pair launcher may be registered from /owner rather than baked in: one registry read (cached a minute) sets it.
  try { const { getArcContracts } = await import("@/lib/client/arcContractsClient"); await getArcContracts(); } catch { /* env-only */ }
  let launchers: string[] = [];
  try { launchers = arcLaunchersFor(cfg ?? getChain("arc-mainnet")); } catch { launchers = []; }
  if (!launchers.length) return null;
  return resolveArcTokenLauncher(read, token, launchers);
}

export type { ArcTokenLauncher, Address };
