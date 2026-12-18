import "server-only";
/** Server side of lib/padWiring.ts: a token's owning pad and that pad's router, locker and
 *  graduator, read through the chain's PublicClient. See that file for why every per-token
 *  answer has to come from the pad that launched the token. */
import type { Address } from "viem";
import { ownerPadOf, allWirings, wiringOf, type PadChain, type PadRead, type PadWiring } from "../padWiring";
import { padAbiForClient } from "../padShape";
import type { ChainClients } from "./client";

export function padChainOfClients(c: ChainClients): PadChain {
  return {
    chainId: c.cfg.chainId,
    contracts: {
      launchpad: c.addr.launchpad,
      router: c.addr.router,
      locker: c.addr.locker,
      curveGraduator: c.addr.curveGraduator,
      curveV2Locker: c.addr.curveV2Locker,
      legacyLaunchpads: c.addr.legacyLaunchpads,
    },
  };
}

const readerOf = (c: ChainClients): PadRead => (a) =>
  c.publicClient.readContract({ address: a.address, abi: a.abi, functionName: a.functionName as never, args: a.args as never });

/** The wiring of the pad that launched `token`; the current pad's when no pad claims it or
 *  the chain cannot be read, so a caller's own read fails the way it did before. */
export async function tokenWiring(c: ChainClients, token: Address): Promise<PadWiring> {
  const chain = padChainOfClients(c);
  try {
    const found = await ownerPadOf(chain, token, readerOf(c), (pad) => padAbiForClient(c.publicClient, c.cfg.chainId, pad));
    if (found) return found.wiring;
  } catch {
    /* unreadable: fall through to the current pad */
  }
  return wiringOf(chain, c.addr.launchpad, readerOf(c));
}

const infraCache = new Map<string, { at: number; addrs: string[] }>();

/** Every contract any of this chain's pads deployed: pads, routers, lockers, graduators, v2
 *  lockers. For filters that must not count platform plumbing as a holder or an investor. */
export async function platformAddresses(c: ChainClients): Promise<string[]> {
  const hit = infraCache.get(c.cfg.key);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.addrs;
  const ws = await allWirings(padChainOfClients(c), readerOf(c));
  const addrs = [...new Set(ws.flatMap((w) => [w.pad, w.router, w.locker, w.curveGraduator, w.curveV2Locker]).filter(Boolean).map((a) => a.toLowerCase()))];
  infraCache.set(c.cfg.key, { at: Date.now(), addrs });
  return addrs;
}

/** Every pad's wiring on this chain, current first. */
export function chainWirings(c: ChainClients): Promise<PadWiring[]> {
  return allWirings(padChainOfClients(c), readerOf(c));
}
