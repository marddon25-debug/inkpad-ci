"use client";
// Fees + a pre-flight for a bridge's origin transaction (Relay deposit, LI.FI route).
//
// Measured 2026-10-28 (Arc tx 0x273d579d…dfc2, Arc USDC -> Robinhood ETH via Relay): Relay's route
// swapped USDC -> cirBTC through KyberSwap into a CLPool (0x86a68d…) whose swap hook (0xc0ed888a…)
// reverts "IG" in afterSwap whenever the transaction pays a PRIORITY FEE. The same call replayed
// at the same state passed with tip 0 and reverted with the wallet's 2 gwei tip. The aggregators
// pick that pool only on some quotes, so the failure came and went. Arc includes zero-tip
// transactions, so on Arc the origin transaction is sent at tip 0 (max fee = 2x base fee).
//
// Every origin transaction is also simulated with those exact fees before the wallet opens: a
// route that would revert is refused (and re-quoted by the caller) instead of costing the user gas.
import { call, getBlock } from "wagmi/actions";
import type { Address, Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";

const ARC_CHAIN_ID = 5042;

export type SendFees = { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };

/** The fee fields to send with: tip 0 on Arc (see above), the wallet's own choice elsewhere. */
export async function bridgeSendFees(chainId: number): Promise<SendFees> {
  if (chainId !== ARC_CHAIN_ID) return {};
  const b = await getBlock(wagmiConfig, { chainId, blockTag: "latest" });
  const base = b.baseFeePerGas ?? 20_000_000_000n;
  return { maxFeePerGas: base * 2n, maxPriorityFeePerGas: 0n };
}

/** Simulate the transaction exactly as it will be sent. Resolves on success; throws the revert reason. */
export async function preflightSend(p: { chainId: number; account: Address; to: Address; data: Hex; value: bigint; fees: SendFees }): Promise<void> {
  try {
    await call(wagmiConfig, { chainId: p.chainId, account: p.account, to: p.to, data: p.data, value: p.value, ...p.fees });
  } catch (e: any) {
    const why = String(e?.shortMessage ?? e?.details ?? e?.message ?? "reverted").split("\n")[0].slice(0, 160);
    throw Object.assign(new Error(why), { preflight: true });
  }
}
