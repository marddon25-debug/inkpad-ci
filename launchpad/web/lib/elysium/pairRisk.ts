// Elysium pairs whose way back to HYPE is not guaranteed (owner 2026-11-05: "warn users about KNTQ pairs on the site";
// facts: pushapp/boxa-audit-2026-11-05.md). Boxa's stock pegs are the ONLY liquidity in their Uniswap v3 pools, an admin
// can pull it and a guardian can pause it:
//   - KNTQ: the peg is paused (guardian, block 241,003) and Boxa's KNTQ/WHYPE pool holds no liquidity, so a token
//     quoted in KNTQ can't route to HYPE through Boxa's own pool (sell simulations reverted). Re-read live, not assumed.
//   - wNVDAx: the same admin-held, off-chain-priced liquidity, live today: a softer note.
// The buy pre-flight (a token whose sell reverts) is lib/elysium/sellPreflight.ts.
import { parseAbi, type Address, type Hex } from "viem";

export const KNTQ: Address = "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0";
/** Boxa's KNTQ/WHYPE v3 pool (factory 0xd5a7…a1a3 getPool(KNTQ, WHYPE, 500), read 2026-11-05: liquidity 0). */
export const KNTQ_BOXA_POOL: Address = "0x91E584cE45A2faC075161aD4D1e9B6AeccCa50c2";
export const WNVDAX: Address = "0x11265018bf2d5a99fb71efae73ad670203c1df44";

export const KNTQ_WARNING = "Paired with KNTQ: Boxa's KNTQ pool is paused with no liquidity, so selling to HYPE may fail. Check you can sell before buying.";
export const KNTQ_NOTE_LIVE = "Paired with KNTQ through Boxa's KNTQ peg, which its guardian can pause and its admin can empty. Check you can sell before buying.";
export const WNVDAX_NOTE = "wNVDAx's liquidity on Boxa is a peg its admin can withdraw, priced off-chain. Check you can sell before buying.";

export type PairRisk = { level: "warn" | "note"; badge: string; text: string };
type PoolLike = { t0: string; t1: string };

/** The asset `token` is paired with in `pool` (lower-case). */
export function quoteAssetOf(token: string, pool: PoolLike): string {
  const t = token.toLowerCase();
  return (pool.t0.toLowerCase() === t ? pool.t1 : pool.t0).toLowerCase();
}

/** What to tell a buyer about this token's pair. `kntqPoolLiquid`: Boxa's KNTQ pool read live (undefined = not read yet,
 *  treated as the audited state: empty). */
export function pairRisk(token: string, pool: PoolLike | null | undefined, kntqPoolLiquid?: boolean): PairRisk | null {
  const t = token.toLowerCase();
  const q = pool ? quoteAssetOf(t, pool) : "";
  if (q === KNTQ) return kntqPoolLiquid ? { level: "note", badge: "KNTQ pair", text: KNTQ_NOTE_LIVE } : { level: "warn", badge: "KNTQ pair", text: KNTQ_WARNING };
  if (t === WNVDAX.toLowerCase() || q === WNVDAX.toLowerCase()) return { level: "note", badge: "Peg liquidity", text: WNVDAX_NOTE };
  return null;
}

export type Caller = { call: (a: { to: Address; data: Hex; stateOverride?: { address: Address; code?: Hex; balance?: bigint }[]; value?: bigint }) => Promise<{ data?: Hex }>; readContract: (a: any) => Promise<unknown> };

/** Whether Boxa's KNTQ/WHYPE pool holds liquidity now (null when the read failed). */
export async function kntqPoolLiquid(pub: Caller): Promise<boolean | null> {
  try {
    const l = (await pub.readContract({ address: KNTQ_BOXA_POOL, abi: parseAbi(["function liquidity() view returns (uint128)"]), functionName: "liquidity" })) as bigint;
    return l > 0n;
  } catch { return null; }
}
