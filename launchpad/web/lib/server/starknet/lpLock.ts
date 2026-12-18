import "server-only";
// Server half of lib/starknet/lockState.ts (live-contract audit H-1): reads a launch's locked range (once: it never
// changes) and its pool's current tick (cached 60 s), and answers "locked" / "not-effective" / "unknown".
import { EKUBO } from "../../starknet/constants";
import { hexFelt, sameAddress } from "../../starknet/encode";
import { poolKeyFelts } from "../../starknet/ekubo";
import { V2, V5 } from "../../starknet/v2";
import { lockByConstruction, lockVerdict, type LpLock } from "../../starknet/lockState";
import { selector, snCall, snRpc } from "./rpc";
import type { StarknetLaunch } from "./launches";

const TAX_POOLS = [V2.taxPool, ...(V5 ? [V5.taxPool] : [])];
const POSITION_UPDATED = BigInt(selector("PositionUpdated"));
const i129 = (mag: string, sign: string) => Number(BigInt(mag)) * (BigInt(sign) ? -1 : 1);

type G = { bounds: Map<string, { lower: number; upper: number } | null>; memo: Map<string, { at: number; v: LpLock }> };
const g = globalThis as unknown as { __snLpLock?: G };
const S: G = (g.__snLpLock ??= { bounds: new Map(), memo: new Map() });

/** The locked position's bounds from the launch receipt's Core PositionUpdated (locker = Positions, salt = the
 *  NFT id, the launch pool, liquidity added). null = not found. Cached for good (bounds are immutable). */
async function lockedBounds(l: StarknetLaunch): Promise<{ lower: number; upper: number } | null> {
  if (S.bounds.has(l.token)) return S.bounds.get(l.token)!;
  if (!l.nftId) return null;
  const rc = await snRpc<{ events?: { from_address: string; keys: string[]; data: string[] }[] }>("starknet_getTransactionReceipt", { transaction_hash: l.txHash });
  const key = poolKeyFelts({ ...l.pool, fee: BigInt(l.pool.fee) });
  const ev = (rc.events ?? []).find((e) => sameAddress(e.from_address, EKUBO.core) && BigInt(e.keys[0] ?? "0x0") === POSITION_UPDATED && e.data.length >= 13
    && sameAddress(e.data[0], EKUBO.positions) && BigInt(e.data[6]) === BigInt(l.nftId) && key.every((k, i) => BigInt(e.data[1 + i]) === BigInt(k)) && BigInt(e.data[11]) !== 0n && BigInt(e.data[12]) === 0n);
  const b = ev ? { lower: i129(ev.data[7], ev.data[8]), upper: i129(ev.data[9], ev.data[10]) } : null;
  S.bounds.set(l.token, b);
  if (S.bounds.size > 5_000) S.bounds.delete(S.bounds.keys().next().value!);
  return b;
}

/** Is `l`'s liquidity effectively locked now? Never throws ("unknown" on any failed read). */
export async function lpLockOf(l: StarknetLaunch): Promise<LpLock> {
  if (lockByConstruction(l, TAX_POOLS)) return "locked";
  const hit = S.memo.get(l.token);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  let v: LpLock = "unknown";
  try {
    const [b, pp] = await Promise.all([lockedBounds(l), snCall(EKUBO.core, "get_pool_price", poolKeyFelts({ ...l.pool, fee: BigInt(l.pool.fee) }))]);
    // get_pool_price: sqrt_ratio u256, tick i129
    if (b) v = lockVerdict({ ...b, tick: i129(pp[2], pp[3]), initialTick: l.initialTick, tickSpacing: l.pool.tickSpacing, tokenIs0: sameAddress(l.pool.token0, l.token) });
  } catch {
    if (hit) return hit.v;
  }
  S.memo.set(l.token, { at: Date.now(), v });
  if (S.memo.size > 5_000) S.memo.delete(S.memo.keys().next().value!);
  return v;
}

/** The last lock verdict for a launch (any age), without reading; "unknown" (shown "-") when never read. */
export function lpLockPeek(l: StarknetLaunch): LpLock {
  if (lockByConstruction(l, TAX_POOLS)) return "locked";
  return S.memo.get(l.token)?.v ?? "unknown";
}

/** The given launches' tokens whose lock is not effective (board / TEK / vetted lists drop these). */
export async function notLockedSet(ls: readonly StarknetLaunch[]): Promise<Set<string>> {
  const v = await Promise.all(ls.map((l) => lpLockOf(l)));
  return new Set(ls.filter((_, i) => v[i] === "not-effective").map((l) => hexFelt(BigInt(l.token))));
}
