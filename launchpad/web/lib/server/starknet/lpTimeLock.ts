import "server-only";
// Server reads for the STARKPad LP lock card (lib/starknet/lpTimeLock.ts, cairo/lp_lock): the token's pool (whether
// it takes outside liquidity, its price) and the account's locked positions in that pool (what each holds, the fees
// a claim pays now, the unlock). Read-only; every lock, claim and withdraw is the wallet's own transaction.
// Unread values stay null (the card shows "-"), never guessed.
import { EKUBO } from "../../starknet/constants";
import { poolKeyFelts, type PoolKey } from "../../starknet/ekubo";
import { hexFelt, i129, sameAddress, snAddress } from "../../starknet/encode";
import { ekuboPayable } from "../../starknet/lockState";
import { LP_TIME_LOCK, decodeIds, decodeLock, decodeTokenInfo, fullRange, poolTakesLiquidity } from "../../starknet/lpTimeLock";
import { getLaunch } from "./launches";
import { snCall } from "./rpc";
import { tokenMeta } from "./tokens";

export interface LpLockToken { address: string; symbol: string; decimals: number }
export interface LpLockPool {
  key: { token0: string; token1: string; fee: string; tickSpacing: number; extension: string };
  bounds: { lower: number; upper: number };
  token0: LpLockToken;
  token1: LpLockToken;
  /** the pool's sqrt price (Q128, decimal string); null = unread */
  sqrtRatio: string | null;
  /** false: the pool refuses outside liquidity (a taxed or fee-locker launch) */
  takesLiquidity: boolean;
}
export interface LpLockRow {
  id: string;
  unlockAt: number;
  lockedAt: number;
  /** what the position holds now (raw); null = unread */
  amount0: string | null;
  amount1: string | null;
  /** what a claim pays now (raw, after Ekubo's cut on collection); null = unread */
  claim0: string | null;
  claim1: string | null;
}
export interface LpLockView {
  enabled: boolean;
  lock: string;
  pool: LpLockPool | null;
  /** the account's locks in this token's pool; null = not read (no account, or the read failed) */
  locks: LpLockRow[] | null;
}

const memo = new Map<string, { at: number; v: LpLockView }>();
const MEMO_MS = 10_000;
const cap = <K, V>(m: Map<K, V>, n: number) => { if (m.size > n) m.delete(m.keys().next().value!); };
const meta = async (a: string): Promise<LpLockToken> => {
  const t = await tokenMeta(a).catch(() => null);
  return { address: snAddress(a), symbol: t?.symbol ?? "token", decimals: t?.decimals ?? 18 };
};

/** The card's view for `token` (a STARKPad launch) and, when given, `account`'s locks. null = not a STARKPad launch. */
export async function lpLockView(tokenIn: unknown, accountIn: unknown, opts: { fresh?: boolean } = {}): Promise<LpLockView | null> {
  const token = snAddress(tokenIn), account = snAddress(accountIn);
  if (!token) return null;
  if (!LP_TIME_LOCK) return { enabled: false, lock: "", pool: null, locks: null };
  const k = `${token}:${account}`;
  const hit = memo.get(k);
  if (!opts.fresh && hit && Date.now() - hit.at < MEMO_MS) return hit.v;
  const l = await getLaunch(token);
  if (!l) return null;
  const key: PoolKey = { ...l.pool, fee: BigInt(l.pool.fee) };
  const takesLiquidity = !l.feeLocker && poolTakesLiquidity(l.pool.extension);
  const [token0, token1, sqrtRatio] = await Promise.all([
    meta(l.pool.token0),
    meta(l.pool.token1),
    snCall(EKUBO.core, "get_pool_price", poolKeyFelts(key)).then((r) => (BigInt(r[0]) + (BigInt(r[1]) << 128n)).toString(), () => null),
  ]);
  const pool: LpLockPool = {
    key: { token0: snAddress(l.pool.token0), token1: snAddress(l.pool.token1), fee: String(l.pool.fee), tickSpacing: l.pool.tickSpacing, extension: hexFelt(BigInt(l.pool.extension || "0x0")) },
    bounds: fullRange(l.pool.tickSpacing),
    token0,
    token1,
    sqrtRatio: sqrtRatio && sqrtRatio !== "0" ? sqrtRatio : null,
    takesLiquidity,
  };
  const locks = account ? await locksIn(account, key).catch(() => null) : null;
  const v: LpLockView = { enabled: true, lock: LP_TIME_LOCK, pool, locks };
  memo.set(k, { at: Date.now(), v });
  cap(memo, 2_000);
  return v;
}

/** `account`'s locks whose pool is `key`'s (same tokens, fee, spacing, extension). */
async function locksIn(account: string, key: PoolKey): Promise<LpLockRow[]> {
  const ids = decodeIds(await snCall(LP_TIME_LOCK, "locks_of", [account])).slice(0, 50);
  const rows = await Promise.all(ids.map(async (id): Promise<LpLockRow | null> => {
    const rec = decodeLock(await snCall(LP_TIME_LOCK, "get_lock", [hexFelt(id)]));
    if (!rec || !sameAddress(rec.owner, account)) return null;
    const k = rec.key;
    if (!sameAddress(k.token0, key.token0) || !sameAddress(k.token1, key.token1) || k.fee !== key.fee || k.tickSpacing !== key.tickSpacing || BigInt(k.extension) !== BigInt(key.extension)) return null;
    const info = await snCall(EKUBO.positions, "get_token_info", [hexFelt(id), ...poolKeyFelts(k), ...i129(rec.bounds.lower), ...i129(rec.bounds.upper)]).then(decodeTokenInfo, () => null);
    return {
      id: id.toString(),
      unlockAt: rec.unlockAt,
      lockedAt: rec.lockedAt,
      amount0: info ? info.amount0.toString() : null,
      amount1: info ? info.amount1.toString() : null,
      claim0: info ? ekuboPayable(info.fees0).toString() : null,
      claim1: info ? ekuboPayable(info.fees1).toString() : null,
    };
  }));
  return rows.filter((r): r is LpLockRow => !!r).sort((a, b) => a.unlockAt - b.unlockAt);
}
