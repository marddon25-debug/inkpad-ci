// VOLTA-family tokens (a Flaunch fork on Elysium; owner 2026-11-09: "claim dividends and related taxes are not shown
// there .. on the bundler page"). Read off the chain (Volta $UNIPAD 0x7f89…bc26, its pool hook 0x3ab8…e5dc):
//  - every swap's fee is split by the hook (PoolFeesDistributed): ~63% to the token's fee recipient, ~30% to Volta, two
//    ~3.5% shares into a per-pool vault (hook.feeVault(), 0xb074…f4ba: balanceOf(poolId, 0|1));
//  - the recipient shares sit in a FEE ESCROW (hook.pairedTokenFeeEscrow(poolId), 0x3d36…d9a5), per wallet and paired
//    currency: balances(wallet, currency). The wallet itself collects with withdrawFees(currency, to, unwrap=true)
//    (simulated from the fee wallet: 55k gas, pays native HYPE; a wallet owed nothing is a no-op, never a revert);
//  - the vault pays out only to Volta's keepers (withdraw reverts 0xafc58240 for any other caller): no wallet can claim
//    it, so it is shown, not offered.
// No "@/" imports (unit-tested from node).
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";

export const VOLTA_HOOK_ABI = parseAbi([
  "function pairedTokenFeeEscrow(bytes32 poolId) view returns (address)",
  "function feeVault() view returns (address)",
]);
export const VOLTA_ESCROW_ABI = parseAbi([
  "function balances(address recipient, address currency) view returns (uint256)",
  "function withdrawFees(address currency, address recipient, bool unwrap)",
]);
export const VOLTA_VAULT_ABI = parseAbi(["function balanceOf(bytes32 poolId, uint8 kind) view returns (uint256)"]);

export type VoltaFees = { hook: Address; escrow: Address; vault: Address | null; poolId: Hex; currency: Address };
type PoolLike = { v?: string; hooks?: string | null; id?: string | null; t0?: string; t1?: string };
const ZERO = "0x0000000000000000000000000000000000000000";

/** The token's Volta fee escrow (and vault), or null when its pool isn't a Volta-family v4 hook. */
export async function voltaFeesOf(p: PublicClient, token: string, pool: PoolLike | null | undefined): Promise<VoltaFees | null> {
  if (!pool || pool.v !== "v4" || !pool.hooks || BigInt(pool.hooks) === 0n || !pool.id || !/^0x[0-9a-f]{64}$/i.test(pool.id)) return null;
  const hook = getAddress(pool.hooks), poolId = pool.id as Hex;
  const escrow = await p.readContract({ address: hook, abi: VOLTA_HOOK_ABI, functionName: "pairedTokenFeeEscrow", args: [poolId] }).catch(() => null);
  if (!escrow || BigInt(escrow) === 0n) return null;
  const vault = await p.readContract({ address: hook, abi: VOLTA_HOOK_ABI, functionName: "feeVault" }).catch(() => null);
  // fees are kept in the pool's other currency (native HYPE = 0x0 for a HYPE pair)
  const t = token.toLowerCase();
  const other = (pool.t0 ?? ZERO).toLowerCase() === t ? pool.t1 ?? ZERO : pool.t0 ?? ZERO;
  return { hook, escrow: getAddress(escrow), vault: vault && BigInt(vault) !== 0n ? getAddress(vault) : null, poolId, currency: getAddress(other) };
}

/** What each wallet can collect from the escrow (wei of the paired currency), in input order. A failed read is null. */
export async function readVoltaOwed(p: PublicClient, v: VoltaFees, wallets: readonly Address[]): Promise<(bigint | null)[]> {
  return Promise.all(wallets.map((w) => p.readContract({ address: v.escrow, abi: VOLTA_ESCROW_ABI, functionName: "balances", args: [w, v.currency] }).catch(() => null)));
}

/** The holders' shares held in the pool vault (keeper-only payouts): kinds 0 and 1 together. */
export async function voltaVaultHeld(p: PublicClient, v: VoltaFees): Promise<bigint | null> {
  if (!v.vault) return null;
  const parts = await Promise.all([0, 1].map((k) => p.readContract({ address: v.vault!, abi: VOLTA_VAULT_ABI, functionName: "balanceOf", args: [v.poolId, k] }).catch(() => null)));
  return parts.every((x) => x == null) ? null : parts.reduce<bigint>((s, x) => s + (x ?? 0n), 0n);
}

/** The one transaction a wallet sends to collect its escrow balance to `to`, as native HYPE (unwrap). */
export function voltaWithdrawTx(v: VoltaFees, to: Address): { to: Address; data: Hex; value: bigint; gas: bigint } {
  return { to: v.escrow, data: encodeFunctionData({ abi: VOLTA_ESCROW_ABI, functionName: "withdrawFees", args: [v.currency, to, true] }), value: 0n, gas: 120_000n };
}
