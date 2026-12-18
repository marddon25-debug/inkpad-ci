// Arc USDC (0x3600) keeps its ERC-20 allowances in a plain mapping at slot 10 (measured 2026-11-02 by state override
// against allowance()). Overriding that slot lets a first-time buyer's trade be eth_called BEFORE the approval exists.
// Shared by the swap routes (lib/client/arcRoutes.ts) and the bundle's per-wallet sizing (lib/client/arcWalletBundle.ts:
// a fresh bundle wallet's exact-output size came from a v4Buy simulation that reverted "transfer amount exceeds
// allowance", audit r6 2026-11-11). Pure: viem only.
import { encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from "viem";
import { ARC_MAINNET_USDC } from "@/lib/chains";

export const USDC_ALLOWANCE_SLOT = 10n;

/** A viem `stateOverride` giving `owner` an unlimited Arc USDC allowance to `spender` for one eth_call. */
export function usdcAllowanceOverride(owner: Address, spender: Address): { address: Address; stateDiff: { slot: Hex; value: Hex }[] }[] {
  const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [owner, USDC_ALLOWANCE_SLOT]));
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [spender, inner]));
  return [{ address: getAddress(ARC_MAINNET_USDC), stateDiff: [{ slot, value: `0x${"f".repeat(64)}` as Hex }] }];
}
