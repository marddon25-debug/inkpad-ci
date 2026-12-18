// Gas arithmetic for the bulk tools, free of wallet and network code so it can be tested on its own.
import type { Address } from "viem";

/** Gas units of one USDC approve, one CCTP burn, one ERC-20 transfer (UniPad's fee). */
export const GAS_UNITS = { approve: 65_000n, burn: 230_000n, transfer: 70_000n } as const;

/** Gas a wallet needs for `burns` transfers (+ one approval, + a fee transfer when it pays UniPad's fee), in wei. */
export const gasNeed = (gasPrice: bigint, burns: number, paysFee: boolean) =>
  gasPrice * (GAS_UNITS.approve + GAS_UNITS.burn * BigInt(burns) + (paysFee ? GAS_UNITS.transfer : 0n));

/** USDC (6 dp) an Arc wallet keeps back for its own gas (approve + burn + UniPad's fee transfer): Arc gas is paid in
 *  the same USDC, so sending the whole balance leaves nothing for gas and the burn reverts. Rounded up. */
export const arcGasKeep = (gasPrice: bigint) => (gasNeed(gasPrice, 1, true) + 10n ** 12n - 1n) / 10n ** 12n;

/** Gas for one plain coin transfer to `to`. 21,000 only fits a plain wallet: a smart account (EIP-7702, Safe) runs
 *  code on receive (21,220 measured for a 7702 wallet on Arc, 2026-11-02), so it is estimated, plus 10%. */
export async function coinGasTo(
  pub: { getCode(a: { address: Address }): Promise<string | undefined>; estimateGas(a: { account: Address; to: Address; value: bigint }): Promise<bigint> },
  from: Address, to: Address, zk = false,
): Promise<bigint> {
  if (zk) return 400_000n;
  // only a code read that ANSWERED "no code" means a plain wallet; a failed read is estimated like a smart account
  const code = await pub.getCode({ address: to }).then((c) => c ?? "0x", () => null);
  if (code === "0x") return 21_000n;
  // value 0: a wallet with nothing in it yet can still be estimated
  const est = await pub.estimateGas({ account: from, to, value: 0n }).catch(() => 100_000n);
  return est + est / 10n;
}
