import "server-only";
// Where the pools of Ink stand, now or at any block before: Uniswap's pool manager hands out thousands of its slots in one
// answer (measured 2026-12-22: 3,893 pools in 230 ms, a day back in 390 ms), the older kinds are asked one by one through
// Multicall3.
import { createPublicClient, encodeFunctionData, http, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { INKPAD } from "../site";
import { idOf, type PoolRow, type State } from "../market";
import { POOL_MANAGER } from "../swap/sim";
import { clientsFor } from "../../server/client";
import { MULTICALL3 } from "../../server/cache";

const SLOTS = parseAbi(["function extsload(bytes32[] slots) view returns (bytes32[])"]);
const OLD = parseAbi(["function slot0() view returns (uint160 root)", "function getReserves() view returns (uint256 a, uint256 b)", "function balanceOf(address) view returns (uint256)"]);
const AT_ONCE = 4_000, Q96 = 2 ** 96;

let own: PublicClient | null = null;
/** `INK_MARKET_RPC`: a node of its own for the list of all tokens. A test's node is a copy of the chain that fetches every
 *  slot it is asked for from afar, one by one. `logs`: the one that hands out thousands of blocks of them at a time. */
export function node(what: "state" | "logs" = "state"): PublicClient {
  if (process.env.INK_MARKET_RPC) return (own ??= createPublicClient({ transport: http(process.env.INK_MARKET_RPC, { timeout: 8_000, retryCount: 1 }) }));
  const c = clientsFor(INKPAD.chainKey);
  return (what === "logs" ? c.logClient : c.publicClient) as PublicClient;
}
export const headNow = async (): Promise<number> => Number(await node().getBlockNumber({ cacheTime: 0 }));

const slots = new WeakMap<PoolRow, bigint>();
/** The place of a pool's price in the manager's memory; its liquidity stands three further on. */
function slotOf(p: PoolRow): bigint {
  let s = slots.get(p);
  if (s === undefined) slots.set(p, (s = BigInt(keccak256(`${idOf(p) as Hex}${"6".padStart(64, "0")}`))));
  return s;
}
async function words(at: readonly bigint[], block?: number): Promise<string[]> {
  const parts: string[][] = [];
  for (let i = 0; i < at.length; i += AT_ONCE) parts.push(at.slice(i, i + AT_ONCE).map((s) => `0x${s.toString(16).padStart(64, "0")}`));
  const said = await Promise.all(parts.map((l) => node().request({ method: "eth_call", params: [{ to: POOL_MANAGER, data: encodeFunctionData({ abi: SLOTS, functionName: "extsload", args: [l as Hex[]] }) }, block === undefined ? "latest" : `0x${block.toString(16)}`] })));
  return said.flatMap((hex, i) => {
    if (hex.length !== 2 + 64 * (2 + parts[i].length)) throw new Error("the pools did not read");
    return parts[i].map((_, k) => hex.slice(130 + 64 * k, 194 + 64 * k));
  });
}
/** The root of each v4 pool's price (b per a, smallest units); 0 = it was not open yet. */
export const rootsAt = async (pools: readonly PoolRow[], block?: number): Promise<number[]> => (pools.length ? (await words(pools.map(slotOf), block)).map((w) => Number(BigInt(`0x${w.slice(24)}`)) / Q96) : []);
/** And how much stands in it at that price. */
export const liquidityAt = async (pools: readonly PoolRow[], block?: number): Promise<number[]> => (pools.length ? (await words(pools.map((p) => slotOf(p) + 3n), block)).map((w) => Number(BigInt(`0x${w.slice(32)}`))) : []);

/** The older kinds: a v3 pool by its price and what it holds, a pair by its two sides. */
export async function olderAt(pools: readonly PoolRow[], block?: number): Promise<(State | null)[]> {
  if (!pools.length) return [];
  const pair = (p: PoolRow) => p.kind === "v2" || p.kind === "solid";
  const asks = pools.flatMap((p): readonly object[] => (pair(p) ? [{ address: p.at as Address, abi: OLD, functionName: "getReserves" as const }]
    : [{ address: p.at as Address, abi: OLD, functionName: "slot0" as const }, ...[p.a, p.b].map((c) => ({ address: c as Address, abi: OLD, functionName: "balanceOf" as const, args: [p.at as Address] as const }))]));
  const said = (await node().multicall({ multicallAddress: MULTICALL3, allowFailure: true, batchSize: 0, contracts: asks as never, ...(block === undefined ? {} : { blockNumber: BigInt(block) }) })) as { status: string; result?: unknown }[];
  let i = 0;
  return pools.map((p) => {
    if (pair(p)) { const r = said[i++]; return r.status === "success" ? { a: Number((r.result as [bigint, bigint])[0]), b: Number((r.result as [bigint, bigint])[1]) } : null; }
    const [root, a, b] = [said[i++], said[i++], said[i++]];
    // (its price from the price itself, its depth from what really stands in it: told as a pool over the whole range)
    if (root.status !== "success" || a.status !== "success" || b.status !== "success") return null;
    const r = Number(root.result as bigint) / Q96;
    return r > 0 ? { root: r, liquidity: Math.min(Number(a.result as bigint) * r, Number(b.result as bigint) / r) } : null;
  });
}
