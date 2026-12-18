// Which Arc launcher owns a token, and its venue/hook — for code that works with tokens of EITHER the Dyn launcher
// (ArcV4LauncherDyn) or the anti-snipe launcher (ArcV4LauncherAS, NEXT_PUBLIC_ARC_AS=1). The candidate list comes
// from lib/chains.ts arcLaunchersFor(); the venue and hook are ALWAYS read from the owning launcher itself, never
// hardcoded. Pure module (viem only), usable client- and server-side; `read` is any readContract-shaped reader.
import { getAddress, parseAbi, type Abi, type Address } from "viem";

const LAUNCHER_ABI = parseAbi([
  "function getLaunch(address) view returns ((address creator,address pool,bytes32 poolId,address quote,uint64 createdAt,uint16 platformBuyBps,uint16 platformSellBps,uint16 creatorBuyBps,uint16 creatorSellBps,uint16 allocatedBps,uint256 openMarketCapUsdc,uint256 initialBuyUsdc))",
  "function poolOf(address) view returns (address)",
  "function venue() view returns (address)",
  "function hook() view returns (address)",
]);
const ZERO = /^0x0{40}$/i;

export type ArcLauncherRead = (args: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }) => Promise<unknown>;
export interface ArcTokenLauncher { launcher: Address; venue: Address; hook: Address }

const cache = new Map<string, ArcTokenLauncher>();
const inflight = new Map<string, Promise<ArcTokenLauncher | null>>();

/** Does `launcher` own `token`? getLaunch(token).creator != 0; a launcher whose getLaunch tuple is a different shape
 *  (the pre-Dyn 10-field launcher) falls back to poolOf(token) != 0. A read that fails is "no". */
async function owns(read: ArcLauncherRead, launcher: Address, token: Address): Promise<boolean> {
  try {
    const l = (await read({ address: launcher, abi: LAUNCHER_ABI as Abi, functionName: "getLaunch", args: [token] })) as { creator?: string };
    return !!l?.creator && !ZERO.test(l.creator);
  } catch {
    try {
      const p = (await read({ address: launcher, abi: LAUNCHER_ABI as Abi, functionName: "poolOf", args: [token] })) as string;
      return !!p && !ZERO.test(p);
    } catch {
      return false;
    }
  }
}

/** The launcher (first match in `launchers`, AS first) that launched `token`, with that launcher's own venue + hook.
 *  null = none of them did (or every read failed — not cached, so the next call retries). Positive answers are cached
 *  (a token's launcher never changes). */
export async function resolveArcTokenLauncher(read: ArcLauncherRead, token: string, launchers: readonly string[]): Promise<ArcTokenLauncher | null> {
  const t = getAddress(token);
  const key = `${t.toLowerCase()}|${launchers.map((l) => l.toLowerCase()).join(",")}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let p = inflight.get(key);
  if (!p) {
    p = (async () => {
      for (const raw of launchers) {
        const launcher = getAddress(raw);
        if (!(await owns(read, launcher, t))) continue;
        const [venue, hook] = (await Promise.all([
          read({ address: launcher, abi: LAUNCHER_ABI as Abi, functionName: "venue", args: [] }),
          read({ address: launcher, abi: LAUNCHER_ABI as Abi, functionName: "hook", args: [] }),
        ])) as [string, string];
        if (!venue || ZERO.test(venue)) throw new Error("The token's Arc launcher has no venue wired.");
        const out = { launcher, venue: getAddress(venue), hook: getAddress(hook) };
        cache.set(key, out);
        return out;
      }
      return null;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}
