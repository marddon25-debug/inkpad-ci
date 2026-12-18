import "server-only";
// Addresses that hold a token for the PLATFORM, not as an investor: the platform owner (its own
// launches' allocations and the platform share of supply land there), the fee wallets, and on Arc
// the launchers' allocation vaults and Uniswap v4's PoolManager (it holds every v4 pool's tokens).
// Kept out of every holder list and top-holder percentage (token page and terminal), like pools
// and lockers already are. Read once an hour per chain; a failed read just leaves the vaults out.
import { getAddress, parseAbi } from "viem";
import { PLATFORM_FEE_OWNER } from "@/lib/platformFees";
import { BUNDLE_FEE_WALLET } from "@/lib/arcWalletBundle";
import { appFeeRecipientEvmOverride } from "@/lib/appFee";
import { arcLaunchersFor, requireChain } from "@/lib/chains";
import { ARC_V4_POOL_MANAGER } from "./arcV4Events";
import { clientsFor } from "./client";

const ZERO = "0x0000000000000000000000000000000000000000";
const ABI = parseAbi(["function allocVault() view returns (address)"]);
const cache = new Map<string, { at: number; addrs: string[] }>();

export async function platformHolderAddresses(chainKey: string): Promise<string[]> {
  const hit = cache.get(chainKey);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.addrs;
  const out = [PLATFORM_FEE_OWNER, BUNDLE_FEE_WALLET, appFeeRecipientEvmOverride() ?? ""];
  if (chainKey === "arc-mainnet") {
    out.push(ARC_V4_POOL_MANAGER);
    let launchers: string[] = [];
    try { launchers = arcLaunchersFor(requireChain("arc-mainnet")); } catch { launchers = []; }
    const pc = clientsFor("arc-mainnet").publicClient;
    const vaults = await Promise.all(launchers.map((l) => pc.readContract({ address: getAddress(l), abi: ABI, functionName: "allocVault" }).catch(() => ZERO)));
    out.push(...launchers, ...vaults);
  }
  const addrs = [...new Set(out.filter((a) => a && a !== ZERO).map((a) => a.toLowerCase()))];
  cache.set(chainKey, { at: Date.now(), addrs });
  return addrs;
}
