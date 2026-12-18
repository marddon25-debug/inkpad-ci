"use client";
// What each leg of a one-transaction bundle buys on a pad v3.2 v4 VENUE (Elysium): the chain has no v4 quoter, so the
// never-deployed VenueBuyProbe (contracts/src/probe) runs the legs IN ORDER inside an eth_call, placed at a scratch
// address by state override with the native total as its balance - the same wrap + sequential venue.buy the
// LaunchBundler does. Measured on Elysium 2026-11-03: 0.01 HYPE → 830,612 A, identical to a fork-sent buy.
import { decodeFunctionResult, encodeFunctionData, getAddress, type Address } from "viem";
import { getPublicClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { VENUE_BUY_PROBE_ABI, VENUE_BUY_PROBE_CODE } from "@/lib/generated/venueBuyProbe";

const SCRATCH = "0x00000000000000000000000000000000000ba5e1" as Address;
/** Chains whose pad routes through a PadV4Venue (no v3 pool, no router.platformFeeBps). */
export const V4_VENUE_CHAINS = new Set([99901]);
export const isV4VenueChain = (chainId: number) => V4_VENUE_CHAINS.has(Number(chainId));

/** Tokens bought by each leg, in order (what the venue sends each recipient, before any token-level transfer levy). */
export async function quoteVenueLegs(chainKey: string, token: Address, amounts: bigint[]): Promise<bigint[]> {
  const cfg = getChain(chainKey);
  const venue = getAddress(cfg.contracts.router);
  const wnative = getAddress(cfg.contracts.weth);
  const total = amounts.reduce((a, b) => a + b, 0n);
  const pub = getPublicClient(wagmiConfig, { chainId: cfg.chainId as never })!;
  const r = await pub.call({
    to: SCRATCH,
    data: encodeFunctionData({ abi: VENUE_BUY_PROBE_ABI, functionName: "probe", args: [venue, wnative, getAddress(token), amounts] }),
    stateOverride: [{ address: SCRATCH, code: VENUE_BUY_PROBE_CODE, balance: total + 10n ** 18n }],
  });
  if (!r.data) throw new Error("The venue quote came back empty.");
  return [...decodeFunctionResult({ abi: VENUE_BUY_PROBE_ABI, functionName: "probe", data: r.data })];
}
