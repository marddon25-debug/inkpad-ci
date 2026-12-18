/** WHICH PAD OWNS A TOKEN, AND THAT PAD'S OWN ROUTER, LOCKER AND GRADUATOR.
 *
 *  A chain can carry several launchpads: the current one, and the ones a redeploy replaced
 *  (`legacyLaunchpads`). Each pad was deployed with its OWN router, locker and graduator, and
 *  they only recognise that pad's tokens: `LaunchRouter` authenticates a pool by asking its
 *  pad `poolOf(token)`, and a locker only holds positions its pad put there. So every
 *  per-token action - a trade, a lock read, an LP-fee claim, a lock extension - has to use the
 *  wiring of the pad that launched that token, not the chain's current one.
 *
 *  Measured 2026-09-26 on production after the Robinhood / BNB Chain / Monad redeploy: every
 *  token launched before it resolved against the NEW pad, which answers `getLaunch` with a zero
 *  struct for a token it did not launch, so buys and sells went to a router that reverts, and
 *  lock proofs asked a locker that had never heard of the position. Arc had carried the same
 *  gap since its 2026-09-16 pad replacement.
 *
 *  Isomorphic: the caller supplies the read (wagmi in the browser, a viem PublicClient on the
 *  server) and the per-pad `getLaunch` ABI (legacy pads may predate `gradV2`, see padShape.ts).
 */
import { getAddress, type Abi, type Address } from "viem";
import { isRevert } from "./client/rpcErrors";

const ZERO = "0x0000000000000000000000000000000000000000";

export type PadRead = (args: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }) => Promise<unknown>;

/** The slice of a chain config this needs. `curveGraduator` must already be gated the way
 *  `curveGraduatorFor` gates it: a graduator only exists where a v2 factory does. */
export interface PadChain {
  chainId: number;
  contracts: {
    launchpad: string;
    router: string;
    locker: string;
    curveGraduator?: string;
    curveV2Locker?: string;
    legacyLaunchpads?: string[];
  };
}

export interface PadWiring {
  pad: Address;
  router: Address;
  locker: Address;
  /** "" where the pad graduates curves onto v3 (no v2 graduator). */
  curveGraduator: string;
  curveV2Locker: string;
  /** False for a pad a redeploy replaced. */
  current: boolean;
}

const WIRING_ABI = [
  { type: "function", name: "router", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "locker", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "graduator", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const satisfies Abi;

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a.trim()) && a.trim().toLowerCase() !== ZERO;

/** Every v3 pad on the chain, current first. */
export function padsOf(c: PadChain): Address[] {
  const all = [c.contracts.launchpad, ...(c.contracts.legacyLaunchpads ?? [])].filter(isAddr).map((a) => getAddress(a.trim()));
  return all.filter((a, i) => all.findIndex((b) => b.toLowerCase() === a.toLowerCase()) === i);
}

const wiringCache = new Map<string, PadWiring>();

/** The router, locker and graduator a pad was deployed with. The current pad's come from the
 *  config (the launch guard proves they match the chain before any launch); a replaced pad's
 *  are read from the pad itself, because nobody kept them in the config. Cached for ever: all
 *  three are fixed at construction, except `graduator`, which only an admin can SET on a pad
 *  that had none - and a replaced pad has no one left setting anything. */
export async function wiringOf(c: PadChain, pad: Address, read: PadRead): Promise<PadWiring> {
  const current = pad.toLowerCase() === (c.contracts.launchpad ?? "").trim().toLowerCase();
  if (current) {
    return {
      pad,
      router: getAddress(c.contracts.router),
      locker: getAddress(c.contracts.locker),
      curveGraduator: isAddr(c.contracts.curveGraduator) ? getAddress(c.contracts.curveGraduator!.trim()) : "",
      curveV2Locker: isAddr(c.contracts.curveV2Locker) ? getAddress(c.contracts.curveV2Locker!.trim()) : "",
      current: true,
    };
  }
  const key = `${c.chainId}:${pad.toLowerCase()}`;
  const hit = wiringCache.get(key);
  if (hit) return hit;
  // router and locker are REQUIRED: a failure here is an outage, and it propagates, because a
  // guessed router is one a trade would be signed against.
  const [router, locker] = (await Promise.all([
    read({ address: pad, abi: WIRING_ABI as unknown as Abi, functionName: "router" }),
    read({ address: pad, abi: WIRING_ABI as unknown as Abi, functionName: "locker" }),
  ])) as [string, string];
  // graduator is optional: pads older than the v2 venue have no such getter (a revert), and a
  // pad that never had one answers zero.
  let graduator = "";
  try {
    const g = String(await read({ address: pad, abi: WIRING_ABI as unknown as Abi, functionName: "graduator" }));
    graduator = isAddr(g) ? getAddress(g) : "";
  } catch (e) {
    if (!isRevert(e)) throw e;
  }
  let v2Locker = "";
  if (graduator) {
    try {
      const l = String(await read({ address: graduator as Address, abi: WIRING_ABI as unknown as Abi, functionName: "locker" }));
      v2Locker = isAddr(l) ? getAddress(l) : "";
    } catch (e) {
      if (!isRevert(e)) throw e;
    }
  }
  if (!isAddr(router) || !isAddr(locker)) throw new Error(`Launchpad ${pad} reports no router or locker.`);
  const w: PadWiring = {
    pad, router: getAddress(router), locker: getAddress(locker),
    curveGraduator: graduator, curveV2Locker: v2Locker, current: false,
  };
  wiringCache.set(key, w);
  return w;
}

/** Every pad's wiring, current first. For code that has to recognise ANY of this chain's
 *  contracts - an infra-address filter, a venue allow-list - rather than one token's. */
export async function allWirings(c: PadChain, read: PadRead): Promise<PadWiring[]> {
  const out: PadWiring[] = [];
  for (const pad of padsOf(c)) {
    try {
      out.push(await wiringOf(c, pad, read));
    } catch {
      // one unreadable replaced pad must not hide the others; the current one never throws
    }
  }
  return out;
}

const ownerCache = new Map<string, Address>();

/** The pad that launched `token`, with its wiring and the launch record it returned. A pad
 *  that did not launch a token still answers `getLaunch` - with a ZERO struct - so ownership is
 *  a non-zero pool: every real launch has one from the moment it exists.
 *
 *  Null means no pad on this chain launched it. A transport failure is NOT that: it throws,
 *  because "we could not ask" must never read as "not ours". */
export async function ownerPadOf(
  c: PadChain,
  token: Address,
  read: PadRead,
  abiAt: (pad: Address) => Promise<Abi>,
): Promise<{ wiring: PadWiring; launch: Record<string, unknown> } | null> {
  const key = `${c.chainId}:${token.toLowerCase()}`;
  const known = ownerCache.get(key);
  const order = known ? [known] : padsOf(c);
  for (const pad of order) {
    let st: Record<string, unknown> | undefined;
    try {
      st = (await read({ address: pad, abi: await abiAt(pad), functionName: "getLaunch", args: [token] })) as Record<string, unknown>;
    } catch (e) {
      if (!isRevert(e)) throw e;
      continue;
    }
    const pool = String(st?.pool ?? "");
    if (isAddr(pool)) {
      ownerCache.set(key, pad);
      return { wiring: await wiringOf(c, pad, read), launch: st! };
    }
  }
  if (known) ownerCache.delete(key); // a cached owner that no longer answers: ask all again next time
  return null;
}
