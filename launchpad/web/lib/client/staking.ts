// The Uni stock staking pool on Arc (contracts/src/mirror/UniStockStaking.sol): its address, ABI and the staker's
// transactions. Listed once lib/generated/staking-mainnet.json is pending:false (the owner's /owner deploy), or in a
// build with NEXT_PUBLIC_STAKING_PREVIEW=1 (fork / rehearsal: the address is fixed by CREATE2 in advance).
import { erc20Abi, parseAbi, type Address, type Hash } from "viem";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import app from "@/lib/generated/staking-mainnet.json";

export const STAKING = app as { pending: boolean; chainId: number; address: Address; usdc: Address; locksDays: number[]; weightsBps: number[] };
export const stakingLive = (chainId: number | null | undefined) =>
  chainId === STAKING.chainId && (!STAKING.pending || process.env.NEXT_PUBLIC_STAKING_PREVIEW === "1");

export const stakingAbi = parseAbi([
  "function stake(address token, uint256 amount, uint8 tier) returns (uint256)",
  "function withdraw(uint256 id, bool claim)",
  "function claim(uint256[] ids)",
  "function emergencyExit(uint256 id)",
  "function notifyReward(address token, uint256 amount, uint256 duration)",
  "function pause()",
  "function unpause()",
  "function setStakeOpen(address token, bool open)",
  "function rescue(address token, address to, uint256 amount)",
  "function pools(address) view returns (bool listed, bool open, uint64 finish, uint64 last, uint256 rate, uint256 rpw, uint256 staked, uint256 totalWeight)",
  "function positions(uint256) view returns (address owner, address token, uint8 tier, bool open, uint64 start, uint64 unlockAt, uint256 amount, uint256 weight, uint256 rpwPaid, uint256 rewards)",
  "function positionsOf(address) view returns (uint256[])",
  "function earned(uint256) view returns (uint256)",
  "function tokens() view returns (address[])",
  "function paused() view returns (bool)",
  "function pausedAt() view returns (uint64)",
  "function emergencyOpen() view returns (bool)",
  "function usdcOwed() view returns (uint256)",
  "function rescuable(address) view returns (uint256)",
  "function guardian() view returns (address)",
]);

export const EMERGENCY_DELAY_S = 7 * 86_400;
export const TIER_LABEL = ["30 days", "90 days", "1 year"];
const YEAR = 365 * 86_400;

/** Pool row as the contract returns it. */
export type PoolRow = readonly [boolean, boolean, bigint, bigint, bigint, bigint, bigint, bigint];
export type PositionRow = readonly [Address, Address, number, boolean, bigint, bigint, bigint, bigint, bigint, bigint];

/** APR (fraction) of a stake in `tier` of a pool, at token price `px` (USD per whole token). `extra` = raw amount the
 *  staker is about to add (their own stake dilutes the stream). null while the stream is off or nothing to value. */
export function poolApr(p: PoolRow | undefined, tier: number, px: number | null | undefined, decimals: number, nowS: number, extra = 0n): number | null {
  if (!p || !px || px <= 0) return null;
  const [, , finish, , rateScaled, , , totalWeight] = p;
  if (Number(finish) <= nowS || rateScaled === 0n) return 0;
  const w = BigInt(STAKING.weightsBps[tier]);
  const tw = totalWeight + (extra > 0n ? (extra * w) / 10_000n : 0n);
  // a pool with nobody in it yet: quote what one whole token in this tier would earn alone
  const weight = tw > 0n ? tw : (10n ** BigInt(decimals) * w) / 10_000n;
  const usdcPerYear = (Number(rateScaled) / 1e18 / 1e6) * YEAR;
  const tokensPerWeight = Number(w) / 10_000 / (Number(weight) / 10 ** decimals);
  return (usdcPerYear * tokensPerWeight) / px;
}

async function sent(hash: Hash, what: string) {
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: STAKING.chainId, hash });
  if (rc.status !== "success") throw new Error(`${what} reverted: ${hash}`);
  return hash;
}

export async function stakeTokens(p: { user: Address; token: Address; amount: bigint; tier: number; onStep?: (s: "approve" | "stake") => void }) {
  const c = STAKING.chainId;
  const allowance = await readContract(wagmiConfig, { chainId: c, address: p.token, abi: erc20Abi, functionName: "allowance", args: [p.user, STAKING.address] });
  if (allowance < p.amount) {
    p.onStep?.("approve");
    await sent(await writeContract(wagmiConfig, { chainId: c, account: p.user, address: p.token, abi: erc20Abi, functionName: "approve", args: [STAKING.address, p.amount] }), "The approval");
  }
  p.onStep?.("stake");
  const call = { chainId: c, account: p.user, address: STAKING.address, abi: stakingAbi, functionName: "stake", args: [p.token, p.amount, p.tier] } as const;
  await simulateContract(wagmiConfig, call);
  return sent(await writeContract(wagmiConfig, call), "The stake");
}

export async function stakingCall(user: Address, fn: "withdraw" | "claim" | "emergencyExit", args: readonly unknown[]) {
  const call = { chainId: STAKING.chainId, account: user, address: STAKING.address, abi: stakingAbi, functionName: fn, args } as never;
  await simulateContract(wagmiConfig, call);
  return sent(await writeContract(wagmiConfig, call), fn === "claim" ? "The claim" : fn === "withdraw" ? "The withdrawal" : "The emergency exit");
}

/** The contract's revert, in words. */
export function stakingErrorText(e: unknown): string {
  const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  const map: Record<string, string> = {
    IsPaused: "Staking is paused right now. Withdrawals after the lock and claims still work.",
    Closed: "New stakes in this stock are closed.",
    NotListed: "This stock isn't listed for staking yet.",
    Locked: "Still locked.",
    NoEmergency: "The early exit opens only after 7 days of pause.",
    BadAmount: "Amount too small.",
  };
  for (const [k, v] of Object.entries(map)) if (m.includes(k)) return v;
  return m.slice(0, 200);
}
