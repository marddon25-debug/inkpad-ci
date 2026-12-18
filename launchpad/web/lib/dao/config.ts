// THE PLATFORM DAO's deployment, per chain - read from lib/generated/dao.json, which
// scripts/sync-dao.mjs copies out of contracts/deployments/dao-<chainId>.json.
//
// Not to be confused with the per-token governance spaces under /dao (lib/client/dao.ts):
// those are off-chain, signature-weighted polls for each launch. This is the on-chain
// UniPad DAO - PadToken, DaoStaking, PadGovernor + timelock, FeeRouter, ReferralRegistry and
// EpochDistributor - and it exists only on chains that have a dao-<chainId>.json.
//
// A chain with no entry (or an entry missing a contract this UI calls) is "not deployed":
// the pages render that state instead of calling addresses that are not there.
import raw from "@/lib/generated/dao.json";

export type Addr = `0x${string}`;

/** chainId -> lib/chains.ts key. scripts/sync-dao.mjs carries the same table (asserted equal
 *  by scripts/dao-ui.test.mjs), since a plain node script cannot import this module. */
export const DAO_CHAIN_KEYS: Readonly<Record<number, string>> = { 5042002: "arc-testnet", 5042: "arc-mainnet" };

/** Multicall3 bytecode confirmed at the canonical address on chains the shared wagmi config
 *  does not (yet) declare it for. Arc Testnet: eth_getCode returned the Multicall3 runtime on
 *  2026-10-15. Reads on any other undeclared chain fall back to one eth_call per read. */
export const DAO_MULTICALL_FALLBACK: Readonly<Record<number, Addr>> = {
  5042002: "0xcA11bde05977b3631167028862bE2a173976CA11",
};

export interface DaoDeployment {
  chainKey: string;
  chainId: number;
  fromBlock: number;
  /** The fee asset (USDC on Arc): FeeRouter books and pays in it, DaoStaking streams it. */
  base: Addr;
  padToken: Addr;
  staking: Addr;
  governor: Addr;
  timelock: Addr;
  feeRouter: Addr;
  referrals: Addr;
  epochDistributor: Addr;
  treasuryVesting?: Addr;
  teamVesting?: Addr;
  opsVesting?: Addr;
  guardian?: Addr;
  epochPoster?: Addr;
  launchpad?: Addr;
  router?: Addr;
  locker?: Addr;
  factory?: Addr;
}

const REQUIRED = ["base", "padToken", "staking", "governor", "timelock", "feeRouter", "referrals", "epochDistributor"] as const;
const OPTIONAL = ["treasuryVesting", "teamVesting", "opsVesting", "guardian", "epochPoster", "launchpad", "router", "locker", "factory"] as const;
const ZERO = /^0x0{40}$/i;
const isAddr = (v: unknown): v is Addr => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !ZERO.test(v);

/** Validate one raw entry. Null when anything the UI calls is missing or malformed, or when
 *  the entry's chainId disagrees with the chain it is filed under. */
export function parseDao(chainKey: string, v: unknown): DaoDeployment | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const chainId = Number(o.chainId);
  if (!Number.isInteger(chainId) || chainId <= 0) return null;
  if (DAO_CHAIN_KEYS[chainId] !== undefined && DAO_CHAIN_KEYS[chainId] !== chainKey) return null;
  const out: Record<string, unknown> = { chainKey, chainId, fromBlock: Math.max(0, Number(o.fromBlock) || 0) };
  for (const k of REQUIRED) {
    if (!isAddr(o[k])) return null;
    out[k] = o[k];
  }
  for (const k of OPTIONAL) if (isAddr(o[k])) out[k] = o[k];
  return out as unknown as DaoDeployment;
}

const TABLE = raw as Record<string, unknown>;

/** The DAO on `chainKey`, or null when it is not deployed there. */
export function daoFor(chainKey: string): DaoDeployment | null {
  return parseDao(chainKey, TABLE[chainKey]);
}

/** Every chain key with a valid DAO entry. */
export function daoChainKeys(): string[] {
  return Object.keys(TABLE).filter((k) => daoFor(k) !== null);
}
