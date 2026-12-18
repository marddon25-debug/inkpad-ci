// Config + ABI for the on-chain ReferralPool (contracts/src/ReferralPool.sol) on Arc. Pure (no
// wagmi), so the node test and both server/client share one source. The deployed address is set
// after the owner deploys (NEXT_PUBLIC_REFERRAL_POOL); until then the pool UI shows "not live yet".
import { getAddress, type Address } from "viem";

/** Arc USDC's ERC-20 view (6 decimals) — the pool's payout token. */
export const ARC_USDC: Address = "0x3600000000000000000000000000000000000000";
// Annotated `number` (not the literal 5042): wagmi's typed actions resolve their chainId overload
// to `never` on a literal id, so every readContract/writeContract below would fail to typecheck.
export const ARC_CHAIN_ID: number = 5042;

/** The deployed ReferralPool address, or null until it is deployed + configured. */
export function referralPoolAddress(): Address | null {
  const s = (process.env.NEXT_PUBLIC_REFERRAL_POOL ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(s) || /^0x0{40}$/i.test(s)) return null;
  try { return getAddress(s); } catch { return null; }
}

export const referralPoolAbi = [
  { type: "constructor", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "owner", type: "address" }, { name: "minClaim", type: "uint256" }] },
  { type: "function", name: "root", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "rootUpdatedAt", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "minClaim", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "claimed", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "claimable", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "claim", stateMutability: "nonpayable", inputs: [{ name: "cumulative", type: "uint256" }, { name: "proof", type: "bytes32[]" }], outputs: [] },
  { type: "function", name: "fund", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "setRoot", stateMutability: "nonpayable", inputs: [{ name: "root", type: "bytes32" }], outputs: [] },
  { type: "function", name: "ownerWithdraw", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

/** Format 6-dp USDC base units as a human string. */
export const fmtUsdc6 = (raw: bigint): string => (Number(raw) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 });
