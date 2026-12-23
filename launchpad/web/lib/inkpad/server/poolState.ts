import "server-only";
// Where the pools of Ink stand, now or at any block before: Uniswap's pool manager hands out thousands of its slots in one
// answer (measured 2026-12-22: 3,893 pools in 230 ms, a day back in 390 ms), the older kinds are asked one by one through
// Multicall3.
import { createPublicClient, encodeFunctionData, fallback, http, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { INKPAD } from "../site";
import { idOf, type PoolRow, type State } from "../market";
import { POOL_MANAGER } from "../swap/sim";
import { clientsFor } from "../../server/client";
import { MULTICALL3 } from "../../server/cache";

const SLOTS = parseAbi(["function extsload(bytes32[] slots) view returns (bytes32[])"]);
const OLD = parseAbi(["function slot0() view returns (uint160 root)", "function getReserves() view returns (uint256 a, uint256 b)", "function balanceOf(address) view returns (uint256)"]);
const AT_ONCE = 4_000, Q96 = 2 ** 96, MANAGER = POOL_MANAGER.toLowerCase();

const own = new Map<string, PublicClient>();
/** `INK_MARKET_RPC`: nodes of its own for the list of all tokens, one after another with commas between them. A test's node
 *  is a copy of the chain that fetches every slot it is asked for from afar, one by one. `logs`: the one that hands out
 *  thousands of blocks of them at a time (the last one named). */
export function node(what: "state" | "logs" = "state"): PublicClient {
  const named = (process.env.INK_MARKET_RPC ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  if (named.length) {
    if (!own.has(what)) own.set(what, createPublicClient({ transport: fallback((what === "logs" ? named.reverse() : named).map((u) => http(u, { timeout: 8_000, retryCount: 1 }))) }));
    return own.get(what)!;
  }
  const c = clientsFor(INKPAD.chainKey);
  return (what === "logs" ? c.logClient : c.publicClient) as PublicClient;
}
export const headNow = async (): Promise<number> => Number(await node().getBlockNumber({ cacheTime: 0 }));

const word = (n: bigint) => n.toString(16).padStart(64, "0"), NOTHING = word(0n);
/** The question up to its list of slots, which is put behind it as it is: thousands of them go out with every look. */
const ASK = encodeFunctionData({ abi: SLOTS, functionName: "extsload", args: [[]] }).slice(0, 74);
const slots = new WeakMap<PoolRow, readonly [root: string, liquidity: string]>();
/** The place of a pool's price in its manager's memory; its liquidity stands three further on. */
function slotsFor(p: PoolRow): readonly [root: string, liquidity: string] {
  let s = slots.get(p);
  if (!s) { const at = BigInt(keccak256(`${idOf(p) as Hex}${word(6n)}`)); slots.set(p, (s = [word(at), word(at + 3n)])); }
  return s;
}
async function words(maker: string, at: readonly string[], block?: number): Promise<string[]> {
  const parts: string[][] = [];
  for (let i = 0; i < at.length; i += AT_ONCE) parts.push(at.slice(i, i + AT_ONCE));
  const said = await Promise.all(parts.map((l) => node().request({ method: "eth_call", params: [{ to: maker as Address, data: `${ASK}${word(BigInt(l.length))}${l.join("")}` as Hex }, block === undefined ? "latest" : `0x${block.toString(16)}`] })));
  return said.flatMap((hex, i) => {
    if (hex.length !== 2 + 64 * (2 + parts[i].length)) throw new Error("the pools did not read");
    return parts[i].map((_, k) => hex.slice(130 + 64 * k, 194 + 64 * k));
  });
}
/** The asked slots of each v4 pool (0 its price, 1 its liquidity), one pool after the other, each from the manager it was
 *  opened at: Uniswap's own, or one of the copies that launch sites have put up. */
async function slotsOf(pools: readonly PoolRow[], which: readonly (0 | 1)[], block?: number): Promise<string[]> {
  const by = new Map<string, number[]>(), n = which.length, out = new Array<string>(pools.length * n);
  pools.forEach((p, i) => { const l = by.get(p.maker); if (l) l.push(i); else by.set(p.maker, [i]); });
  await Promise.all([...by].map(async ([maker, mine]) => {
    // (a copy that hands out no slots has no pool that can be read here; the others are read all the same)
    const got = await words(maker, mine.flatMap((i) => { const s = slotsFor(pools[i]); return which.map((w) => s[w]); }), block).catch((e) => { if (maker === MANAGER || !/revert|did not read/i.test(String((e as Error)?.message))) throw e; return null; });
    mine.forEach((i, k) => { for (let w = 0; w < n; w++) out[i * n + w] = got?.[k * n + w] ?? NOTHING; });
  }));
  return out;
}
const rootIn = (w: string) => Number(BigInt(`0x${w.slice(24)}`)) / Q96, liquidityIn = (w: string) => Number(BigInt(`0x${w.slice(32)}`));
/** The root of each v4 pool's price (b per a, smallest units); 0 = it was not open yet. */
export const rootsAt = async (pools: readonly PoolRow[], block?: number): Promise<number[]> => (pools.length ? (await slotsOf(pools, [0], block)).map(rootIn) : []);
/** And how much stands in it at that price. */
export const liquidityAt = async (pools: readonly PoolRow[], block?: number): Promise<number[]> => (pools.length ? (await slotsOf(pools, [1], block)).map(liquidityIn) : []);
/** Both, in one question. */
export async function standAt(pools: readonly PoolRow[], block?: number): Promise<{ root: number; liquidity: number }[]> {
  const w = pools.length ? await slotsOf(pools, [0, 1], block) : [];
  return pools.map((_, i) => ({ root: rootIn(w[2 * i]), liquidity: liquidityIn(w[2 * i + 1]) }));
}

type Said = { status: "success"; result: unknown } | { status: "failure"; error: unknown };
/** Many small questions as one. A contract may say no to its own; when the one question itself gets no answer that is no
 *  "no" of theirs, and it throws. */
export async function manyAt(contracts: readonly object[], block?: number): Promise<Said[]> {
  const said = (await node().multicall({ multicallAddress: MULTICALL3, allowFailure: true, batchSize: 0, contracts: contracts as never, ...(block === undefined ? {} : { blockNumber: BigInt(block) }) })) as Said[];
  for (const r of said) if (r.status === "failure" && /fetch|timed? ?out|took too long|HTTP request|rate limit/i.test(String((r.error as Error)?.message))) throw r.error;
  return said;
}
/** The older kinds: a v3 pool by its price and what it holds, a pair by its two sides. `price`: only where they stood, and
 *  not how deep. */
export async function olderAt(pools: readonly PoolRow[], block?: number, price = false): Promise<(State | null)[]> {
  if (!pools.length) return [];
  const pair = (p: PoolRow) => p.kind === "v2" || p.kind === "solid";
  const said = await manyAt(pools.flatMap((p): readonly object[] => (pair(p) ? [{ address: p.at, abi: OLD, functionName: "getReserves" }]
    : [{ address: p.at, abi: OLD, functionName: "slot0" }, ...(price ? [] : [p.a, p.b]).map((c) => ({ address: c, abi: OLD, functionName: "balanceOf", args: [p.at] }))])), block);
  let i = 0;
  return pools.map((p) => {
    if (pair(p)) { const r = said[i++]; return r.status === "success" ? { a: Number((r.result as [bigint, bigint])[0]), b: Number((r.result as [bigint, bigint])[1]) } : null; }
    // (its price from the price itself, its depth from what really stands in it: told as a pool over the whole range)
    const root = said[i++], r = root.status === "success" ? Number(root.result as bigint) / Q96 : 0;
    if (price) return r > 0 ? { root: r, liquidity: 0 } : null;
    const a = said[i++], b = said[i++];
    return r > 0 && a.status === "success" && b.status === "success" ? { root: r, liquidity: Math.min(Number(a.result as bigint) * r, Number(b.result as bigint) / r) } : null;
  });
}
