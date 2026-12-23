"use client";
// Money from the connected wallet into the bundle's wallets on Ink: ONE transaction pays all of them or none (Multicall3; 300
// new wallets take 11.1 of the 16.7 million gas a transaction may use, measured 2026-12-22). It used to go to the first wallet,
// which paid the others in waves: one payment refused on the way called sixteen wallets unpaid, and "Fund" pressed again took
// the whole sum out of the main wallet once more. Tested in scripts/inkpad-launchfix.test.mjs.
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { getAccount, sendTransaction, switchChain } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import type { BundleWallet, LegResult } from "@/lib/bundle/adapter";
import { INK_LATE_ROW } from "./bundleText";
import { INK_CHAIN_ID } from "./nodes";
import { inkAsk, inkOutcome } from "./sent";

// (a plain number: the wallet library types its networks one by one, and Ink is only in the builds that serve it)
const INK: number = INK_CHAIN_ID;
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
const PAY_ALL = parseAbi(["function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);

export async function inkFund(p: { owner: Address; legs: readonly { wallet: BundleWallet; amount: bigint }[]; pub: PublicClient; say: (e: unknown) => string; onLeg?: (s: LegResult[]) => void }): Promise<LegResult[]> {
  const rows = (s: Omit<LegResult, "address">): LegResult[] => { const all = p.legs.map((l) => ({ address: l.wallet.address, ...s })); p.onLeg?.(all); return all; };
  const value = p.legs.reduce((s, l) => s + l.amount, 0n), one = p.legs.length === 1;
  const to = one ? getAddress(p.legs[0].wallet.address) : MC3;
  const data = one ? {} : { data: encodeFunctionData({ abi: PAY_ALL, functionName: "aggregate3Value", args: [p.legs.map((l) => ({ target: getAddress(l.wallet.address), allowFailure: false, value: l.amount, callData: "0x" as Hex }))] }) };
  try {
    rows({ phase: "queued", note: "confirm in your wallet" });
    if (getAccount(wagmiConfig).chainId !== INK_CHAIN_ID) await switchChain(wagmiConfig, { chainId: INK_CHAIN_ID });
    // (a gas figure of our own: a wallet that adds half to its own estimate would go over what a transaction may use)
    const gas = ((await p.pub.estimateGas({ account: p.owner, to, value, ...data })) * 115n) / 100n;
    const { hash, count } = await inkAsk(p.owner, () => sendTransaction(wagmiConfig, { chainId: INK, account: p.owner, to, value, gas, ...data }));
    rows({ phase: "sent", hash, note: "landing" });
    const receipt = await inkOutcome(hash, { from: p.owner, count, onLate: (late) => { if (late) rows({ phase: "sent", hash, note: INK_LATE_ROW }); } });
    const block = Number(receipt.blockNumber);
    return receipt.status === "success" ? rows({ phase: "done", hash, block, note: "funded" }) : rows({ phase: "failed", hash, block, note: "The payment was turned back. Nothing left your wallet but the network fee." });
  } catch (e) { return rows({ phase: "failed", note: p.say(e) }); }
}
