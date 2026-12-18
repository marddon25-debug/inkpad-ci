// Pure pieces of the Starknet bridge's failover (no I/O, so tests import them directly). The server modules
// (lib/server/starknet/{bridge,bridgeRpc,cctp,cctpOut,bridgeOut}.ts) build on these.
import { ARC_LANE, RPC_ALTERNATES, type CctpLane } from "../cctp";
import { CCTP_SOURCE_CHAINS } from "../generated/cctpChains";

/** `group`: Layerswap's asset family (USDC.e and USDC are both "USDC", WBTC and tBTC "BTC"). */
export interface BridgeToken { symbol: string; decimals: number; contract: string | null; logo: string; priceUsd: number; group?: string }
export interface BridgePairNetwork { name: string; tokens: BridgeToken[] }
/** One Layerswap pair: `src` on the source side arrives as `dest`. `network` is the non-Starknet side. */
export interface BridgePair { network: string; src: BridgeToken; dest: BridgeToken }

/** Shown when Layerswap answers "Route not found". On 2026-12-08 it answered that for EVERY pair (even ETH ->
 *  Arbitrum, and Base USDC -> Starknet) while /networks still listed them: its routing was down, not the request. */
export const LS_NO_ROUTE = "Layerswap isn't routing this right now - try again in a few minutes";

/** The sentence when Layerswap can't route a non-USDC destination but Circle CCTP reaches that chain. */
export const outFallbackHint = (destToken: string, network: string) =>
  `Layerswap isn't routing ${destToken} to ${network} right now - receive USDC instead (Circle CCTP is working), or try again in a few minutes`;

/**
 * Pairs from the network list alone, for when Layerswap's route endpoints don't answer (it retired /sources and
 * /destinations: 404 "Route not found" for every query, 2026-12-08). A token pairs with the Starknet tokens of the
 * SAME asset family (USDC <-> USDC / USDC.e, USDT0 <-> USDT, BTC <-> WBTC), the same symbol first. A pair listed
 * this way may still not route: its quote says so in plain words, and nothing is ever sent on a pair that didn't quote.
 */
export function pairsByGroup(networks: BridgePairNetwork[], starknet: BridgeToken[], direction: "in" | "out"): BridgePair[] {
  const fam = (t: BridgeToken) => (t.group || t.symbol).toUpperCase();
  const v: BridgePair[] = [];
  for (const n of networks) {
    for (const t of n.tokens) {
      const same = starknet.filter((s) => fam(s) === fam(t)).sort((a, b) => Number(b.symbol === t.symbol) - Number(a.symbol === t.symbol));
      for (const s of same) v.push(direction === "in" ? { network: n.name, src: t, dest: s } : { network: n.name, src: s, dest: t });
    }
  }
  return v;
}

/** Every chain whose USDC can be burned for Starknet over Circle CCTP V2: Circle's generated list plus Arc. Arc's
 *  TokenMessengerV2.remoteTokenMessengers(25) is Starknet's messenger 0x07d4…0f2a (read on chain 2026-12-08) and
 *  Circle's fee Arc -> Starknet is 0 bps both ways (iris /v2/burn/USDC/fees/26/25). */
export const CCTP_INTO_LANES: CctpLane[] = [...CCTP_SOURCE_CHAINS.filter((c) => c.id !== ARC_LANE.id), ARC_LANE];

/** Endpoints for one EVM chain, the lane's / network's own first, then the known alternates; https only, no repeats.
 *  One public node rate-limiting (Arc's rpc.mainnet.arc.io answered -32005 on 2026-12-08) must not hide a live lane
 *  or hold a delivered transfer at "pending". */
export function evmRpcs(primary: string | string[] | undefined, chainId?: number | null): string[] {
  const list = [...(Array.isArray(primary) ? primary : primary ? [primary] : []), ...(chainId ? RPC_ALTERNATES[chainId] ?? [] : [])];
  return list.filter((u, i) => /^https:\/\//.test(u) && list.indexOf(u) === i).slice(0, 5);
}

/** What the user sees for a Layerswap transfer: its "completed" is shown as delivered only once the destination
 *  receipt was read and succeeded; "unverifiable" (a chain with no reader here) keeps Layerswap's word. */
export function deliveredStatus(lsStatus: string, landed: boolean | null | "unverifiable"): { status: string; verified?: boolean } {
  if (lsStatus !== "completed") return { status: lsStatus };
  if (landed === true) return { status: "completed", verified: true };
  if (landed === "unverifiable") return { status: "completed", verified: false };
  return { status: "ls_transfer_pending" };
}
