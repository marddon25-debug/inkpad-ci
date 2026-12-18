"use client";
/** Browser side of lib/padWiring.ts: which pad owns a token, and that pad's own router,
 *  locker and graduator, read through wagmi. */
import { call, readContract } from "wagmi/actions";
import { getAddress, type Abi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { padAbiFor } from "@/lib/padShape";
import { curveGraduatorFor, type LaunchpadChain } from "@/lib/chains";
import { ownerPadOf, allWirings, type PadChain, type PadRead, type PadWiring } from "@/lib/padWiring";
import type { LockChain } from "@/lib/client/lockRead";

export function padChainOf(cfg: LaunchpadChain): PadChain {
  return {
    chainId: cfg.chainId,
    contracts: {
      launchpad: cfg.contracts.launchpad,
      router: cfg.contracts.router,
      locker: cfg.contracts.locker,
      curveGraduator: curveGraduatorFor(cfg),
      curveV2Locker: cfg.contracts.curveV2Locker,
      legacyLaunchpads: cfg.contracts.legacyLaunchpads,
    },
  };
}

const readerFor = (chainId: number): PadRead => (a) =>
  readContract(wagmiConfig, { chainId, address: a.address, abi: a.abi, functionName: a.functionName as never, args: a.args as never });

/** The `getLaunch` ABI a given pad answers with (legacy pads may predate `gradV2`). */
export function padAbiAt(cfg: LaunchpadChain, pad: Address): Promise<Abi> {
  return padAbiFor(cfg.chainId, async (data) => (await call(wagmiConfig, { chainId: cfg.chainId, to: pad, data })).data, pad);
}

/** The pad that launched `token` on this chain, its wiring, and the ABI to read it with. */
export async function tokenPad(cfg: LaunchpadChain, token: string): Promise<{ wiring: PadWiring; abi: Abi; launch: Record<string, unknown> } | null> {
  const t = getAddress(token);
  const found = await ownerPadOf(padChainOf(cfg), t, readerFor(cfg.chainId), (pad) => padAbiAt(cfg, pad));
  if (!found) return null;
  return { ...found, abi: await padAbiAt(cfg, found.wiring.pad) };
}

/** Every pad's wiring on this chain, current first. */
export function chainWirings(cfg: LaunchpadChain): Promise<PadWiring[]> {
  return allWirings(padChainOf(cfg), readerFor(cfg.chainId));
}

/** A lock-proof chain slice pointed at ONE pad's lockers. */
export function lockChainFor(cfg: LaunchpadChain, w: PadWiring): LockChain {
  return {
    chainId: cfg.chainId,
    label: cfg.label,
    explorer: cfg.explorer,
    contracts: { locker: w.locker, curveGraduator: w.curveGraduator, curveV2Locker: w.curveV2Locker },
  };
}
