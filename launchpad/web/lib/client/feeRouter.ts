"use client";
// The chain-reading half of lib/feeRouter.ts: which PadFeeRouter (if any) a trade on this chain / venue
// goes through, its LIVE on-chain rate and fee recipient, and pad v3.2's PlatformSupply status + release.
// Every failure reads as "no router" / "no platform supply": the caller keeps today's path.
import { getAddress, type Address } from "viem";
import { getAccount, getBytecode, readContract, switchChain } from "wagmi/actions";
import { sendCode } from "@/lib/client/sending";
import { wagmiConfig } from "@/lib/wagmi";
import { chainSaidNo } from "@/lib/server/chainAnswer";
import {
  PAD_FEE_ROUTER_ABI, PAD_PLATFORM_SUPPLY_ABI, PLATFORM_SUPPLY_ABI, VENUE_FEE_ROUTER_ABI,
  cleanRouterAddress, type FeeRouterVenue,
} from "@/lib/feeRouter";

export type LiveFeeRouter = { at: Address; bps: number; recipient: Address };

const ZERO = /^0x0{40}$/i;
const codeSeen = new Map<string, true>();

async function hasCode(chainId: number, a: Address): Promise<boolean> {
  const key = `${chainId}:${a.toLowerCase()}`;
  if (codeSeen.has(key)) return true;
  const code = await getBytecode(wagmiConfig, { chainId, address: a });
  if (!code || code === "0x") return false;
  codeSeen.set(key, true);
  return true;
}

/** The router at `at`: deployed, its LIVE `appFeeBps()` (owner-settable, so read per trade) and its
 *  immutable `feeRecipient()`. null when it has no code or does not answer. */
export async function readFeeRouter(chainId: number, at: string): Promise<LiveFeeRouter | null> {
  const a = cleanRouterAddress(at);
  if (!a) return null;
  try {
    const addr = getAddress(a);
    if (!(await hasCode(chainId, addr))) return null;
    const [bps, rec] = await Promise.all([
      readContract(wagmiConfig, { chainId, address: addr, abi: PAD_FEE_ROUTER_ABI, functionName: "appFeeBps" }),
      readContract(wagmiConfig, { chainId, address: addr, abi: PAD_FEE_ROUTER_ABI, functionName: "feeRecipient" }),
    ]);
    return { at: addr, bps: Number(bps), recipient: getAddress(rec as string) };
  } catch {
    return null;
  }
}

/** A pad v3.2 PadV4Venue's one-shot `feeRouter()` (set before any pool). null on an older venue (the
 *  read reverts), a LaunchRouter (no such function) or an unset one. A set one is cached for the
 *  session; a "none" for 10 minutes (the one-shot setter runs before any pool, so it rarely changes). */
const venueRouter = new Map<string, Address>();
const venueNone = new Map<string, number>();
export async function venueFeeRouterAddress(chainId: number, venue: Address | null | undefined): Promise<Address | null> {
  if (!venue || ZERO.test(venue)) return null;
  const key = `${chainId}:${venue.toLowerCase()}`;
  const hit = venueRouter.get(key);
  if (hit) return hit;
  if ((venueNone.get(key) ?? 0) > Date.now()) return null;
  try {
    const r = (await readContract(wagmiConfig, { chainId, address: venue, abi: VENUE_FEE_ROUTER_ABI, functionName: "feeRouter" })) as string;
    if (!r || ZERO.test(r)) {
      venueNone.set(key, Date.now() + 600_000);
      return null;
    }
    const a = getAddress(r);
    venueRouter.set(key, a);
    return a;
  } catch (e) {
    if (!chainSaidNo(e)) throw e; // (not read is not "none": kept, it sent ten minutes of trades the long way)
    venueNone.set(key, Date.now() + 600_000);
    return null;
  }
}

/** The router a trade on `venueKind` would use: a v4 trade uses the VENUE's own `feeRouter()` (its
 *  `sellFor` only answers that router); everything else the chain's configured router, else the pad
 *  router's `feeRouter()` (a v4 chain's curve). null = none. */
export async function feeRouterCandidate(
  cfg: { chainId: number; contracts: { padFeeRouter?: string } },
  venueKind: FeeRouterVenue,
  padRouter: Address | null,
): Promise<Address | null> {
  if (venueKind === "v4") return venueFeeRouterAddress(cfg.chainId, padRouter);
  const configured = cleanRouterAddress(cfg.contracts.padFeeRouter); // = padFeeRouterFor(cfg) in lib/chains.ts
  if (configured) return getAddress(configured);
  return venueFeeRouterAddress(cfg.chainId, padRouter);
}

// ───────────────────────────── PlatformSupply (pad v3.2) ─────────────────────────────

const padPs = new Map<string, Address | null>();
/** `pad.platformSupply()`, or null on a pad without it (live v3 / v3.1). Cached per pad. */
export async function padPlatformSupply(chainId: number, pad: Address | null | undefined): Promise<Address | null> {
  if (!pad || ZERO.test(pad)) return null;
  const key = `${chainId}:${pad.toLowerCase()}`;
  if (padPs.has(key)) return padPs.get(key)!;
  let out: Address | null = null;
  try {
    const r = (await readContract(wagmiConfig, { chainId, address: pad, abi: PAD_PLATFORM_SUPPLY_ABI, functionName: "platformSupply" })) as string;
    out = r && !ZERO.test(r) ? getAddress(r) : null;
  } catch {
    out = null;
  }
  padPs.set(key, out);
  return out;
}

/** The rate a launch opened NOW would be stamped with, from the pad's PlatformSupply. null = none. */
export async function padPlatformSupplyBps(chainId: number, pad: Address | null | undefined): Promise<number | null> {
  const ps = await padPlatformSupply(chainId, pad);
  if (!ps) return null;
  try {
    return Number(await readContract(wagmiConfig, { chainId, address: ps, abi: PLATFORM_SUPPLY_ABI, functionName: "platformSupplyBps" }));
  } catch {
    return null;
  }
}

/** `platformSupplyBps()` on a contract that holds it itself (V2Launcher, ArcV4Launcher). null = none. */
export async function launcherPlatformSupplyBps(chainId: number, launcher: string | null | undefined): Promise<number | null> {
  const a = cleanRouterAddress(launcher);
  if (!a) return null;
  try {
    return Number(await readContract(wagmiConfig, { chainId, address: getAddress(a), abi: PLATFORM_SUPPLY_ABI, functionName: "platformSupplyBps" }));
  } catch {
    return null;
  }
}

/** This token's stamp on a pad's PlatformSupply: stamped, bps, still held. null when unreadable. */
export async function tokenPlatformSupply(chainId: number, ps: Address, token: Address): Promise<{ stamped: boolean; bps: number; held: bigint } | null> {
  try {
    const [stamped, bps, held] = await Promise.all([
      readContract(wagmiConfig, { chainId, address: ps, abi: PLATFORM_SUPPLY_ABI, functionName: "stamped", args: [token] }),
      readContract(wagmiConfig, { chainId, address: ps, abi: PLATFORM_SUPPLY_ABI, functionName: "platformSupplyOf", args: [token] }),
      readContract(wagmiConfig, { chainId, address: ps, abi: PLATFORM_SUPPLY_ABI, functionName: "heldOf", args: [token] }),
    ]);
    return { stamped: Boolean(stamped), bps: Number(bps), held: held as bigint };
  } catch {
    return null;
  }
}

/** A launcher's own `platformSupplyOf(token)` (V2Launcher / ArcV4Launcher: paid at launch, never held). */
export async function launcherTokenPlatformSupply(chainId: number, launcher: string, token: Address): Promise<number | null> {
  const a = cleanRouterAddress(launcher);
  if (!a) return null;
  try {
    return Number(await readContract(wagmiConfig, { chainId, address: getAddress(a), abi: PLATFORM_SUPPLY_ABI, functionName: "platformSupplyOf", args: [token] }));
  } catch {
    return null;
  }
}

/** `PlatformSupply.release(token)`: permissionless, pays only the platform's supply recipient. Simulated
 *  first (a not-yet-graduated launch reverts NotGraduated there, before any signature). */
export async function releasePlatformSupply(chainId: number, ps: Address, token: Address): Promise<`0x${string}`> {
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect a wallet to send the release.");
  const { simulateContract, writeContract, waitForTransactionReceipt } = await sendCode();
  if (acct.chainId !== chainId && acct.connector) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  const request = { chainId, account: acct.address, address: ps, abi: PLATFORM_SUPPLY_ABI, functionName: "release" as const, args: [token] as const };
  await simulateContract(wagmiConfig, request);
  const hash = await writeContract(wagmiConfig, request);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error("The release reverted.");
  return hash;
}
