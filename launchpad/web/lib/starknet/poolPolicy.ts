// Per-token pool policy (owner 2026-12-10): a token pinned to ONE Ekubo pool trades through that pool only on STARKPad
// (swap box, Terminal, TP/SL and limit orders, bundles, snipe, pay-with routes), never through an aggregator for its leg,
// and its displayed price comes from that pool. lib/starknet/poolPolicy.json holds `{ token, onlyPool }` (one entry, or
// a list of them); `onlyPool: null` = no policy, everything exactly as before.
//
//   onlyPool: { quote: "0x04718f5a...", fee: 1, tickSpacing: 19802, extension: "0x0" }
//     fee: a percent (1 = 1%, "1%", 0.3) or Ekubo's raw 0.128 fixed-point fee (a long integer string);
//     extension: "0x0" (or left out) for a plain pool.
//
// The server applies a policy only once its pool exists on Ekubo's core and holds liquidity above a floor
// (lib/server/starknet/poolPolicy.ts). Pure (no network): scripts/sn-pool-policy.test.mjs.
import POLICY_JSON from "./poolPolicy.json";
import { snAddress } from "./encode";
import type { PoolKey } from "./ekubo";

export interface PolicyPoolCfg { quote: string; fee: string | number; tickSpacing: number; extension?: string }
export interface PolicyEntry { token: string; onlyPool: PolicyPoolCfg | null }
/** A token's pinned pool, as a pool key (tokens sorted as Ekubo keys them) and its id in market.ts's form. */
export interface PoolPolicy { token: string; quote: string; key: PoolKey; id: string }

const ONE = 1n << 128n;

/** Ekubo's fee from the config: a percent (1, "1%", 0.3, "0.05") or the raw fixed-point fee (20+ digit integer). */
export function policyFee(v: unknown): bigint | null {
  const s = String(v ?? "").trim().replace(/%$/, "");
  if (/^\d{20,}$/.test(s)) {
    const raw = BigInt(s);
    return raw > 0n && raw < ONE ? raw : null;
  }
  const m = /^(\d{1,2})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return null;
  // percent in millionths, exact: 1% = 2^128 / 100 (Ekubo's own 1% fee, 3402823669209384634633746074317682114)
  const micro = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  if (micro <= 0n || micro >= 100_000_000n) return null;
  return (micro * ONE) / 100_000_000n;
}

/** The pool id market.ts uses ("token0:token1:fee:tickSpacing:extension", fee and extension in decimal). */
export const policyPoolId = (k: PoolKey): string => `${snAddress(k.token0)}:${snAddress(k.token1)}:${BigInt(k.fee)}:${k.tickSpacing}:${BigInt(k.extension)}`;

/** One config entry as a policy; null when it holds no pool or anything in it is malformed (a bad entry never pins). */
export function parsePolicy(e: unknown): PoolPolicy | null {
  const x = e as Partial<PolicyEntry> | null;
  if (!x || typeof x !== "object" || !x.onlyPool || typeof x.onlyPool !== "object") return null;
  const token = snAddress(x.token);
  const quote = snAddress(x.onlyPool.quote);
  const fee = policyFee(x.onlyPool.fee);
  const ts = Number(x.onlyPool.tickSpacing);
  const extRaw = String(x.onlyPool.extension ?? "0x0").trim();
  if (!token || !quote || token === quote || fee === null || !Number.isInteger(ts) || ts < 1 || ts > 1_000_000 || !/^0x[0-9a-fA-F]{1,64}$/.test(extRaw)) return null;
  const [t0, t1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
  const key: PoolKey = { token0: t0, token1: t1, fee, tickSpacing: ts, extension: "0x" + BigInt(extRaw).toString(16) };
  return { token, quote, key, id: policyPoolId(key) };
}

/** Every configured policy (entries with `onlyPool: null` are not policies). `cfg`: the config, the shipped JSON by default
 *  (tests: STARKPAD_POOL_POLICY_TEST_JSON, never read in production). */
export function policies(cfg: unknown = testCfg() ?? POLICY_JSON): PoolPolicy[] {
  const list = Array.isArray(cfg) ? cfg : [cfg];
  const out: PoolPolicy[] = [];
  for (const e of list) {
    const p = parsePolicy(e);
    if (p && !out.some((o) => o.token === p.token)) out.push(p);
  }
  return out;
}
function testCfg(): unknown {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production" || !process.env.STARKPAD_POOL_POLICY_TEST_JSON) return null;
  try { return JSON.parse(process.env.STARKPAD_POOL_POLICY_TEST_JSON); } catch { return null; }
}

/** The configured policy of a token (not yet checked on chain: the server's activePolicy() does that). */
export function configuredPolicy(token: string, cfg?: unknown): PoolPolicy | null {
  const t = snAddress(token);
  if (!t) return null;
  return policies(cfg).find((p) => p.token === t) ?? null;
}

/** Whether a pool id is the token's pinned pool. */
export const isPolicyPool = (p: PoolPolicy | null | undefined, poolId: string | undefined): boolean => !!p && !!poolId && p.id === poolId;

/** A swap path (pool keys from the payer's token on) honours the policies: every hop that touches a pinned token is its
 *  pinned pool. The planner's own check before it hands out a route. */
export function pathHonours(path: readonly PoolKey[], pinned: readonly PoolPolicy[]): boolean {
  for (const k of path) {
    for (const p of pinned) {
      const touches = BigInt(k.token0) === BigInt(p.token) || BigInt(k.token1) === BigInt(p.token);
      if (touches && policyPoolId(k) !== p.id) return false;
    }
  }
  return true;
}
