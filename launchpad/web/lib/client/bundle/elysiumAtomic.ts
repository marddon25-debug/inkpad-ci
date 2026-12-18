"use client";
// Arc's one-transaction bundle buy (ArcBundleBuyRouter.bundleBuyWithPermit) on Elysium: the connected wallet signs ONE
// LaunchBundler.bundleBuyV3LPMin per chunk that wraps the HYPE and buys every bundle wallet's leg on the pad's v4 venue
// in order, each floored at its simulated output less slippage (lib/client/venueQuote.ts). The bundler takes at most 1%
// in the transaction (MAX_FEE_BPS); the rest of the desk's fee is one HYPE transfer after, as Arc tops its router fee up.
import { getAddress, parseAbi, type Address, type Hex } from "viem";
import { readContract, sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { bundleChunkMinClient } from "@/lib/client/exec";
import { ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { quoteVenueLegs } from "@/lib/client/venueQuote";
import { withSlippage } from "@/lib/bundle/plan";
import { explainTradeError } from "@/lib/client/tradeErrors";
import type { LegResult } from "@/lib/bundle/adapter";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";

const CHAIN = "elysium-mainnet";
/** LaunchBundler.MAX_FEE_BPS: the in-transaction cap. */
const IN_TX_MAX_BPS = 100;
/** wallets per transaction: a v4 venue leg measured ~180k gas on the Elysium fork; 40 stays far under the 32M cap */
export const ATOMIC_CHUNK = 40;
const PAD = parseAbi(["function feeRecipient() view returns (address)"]);

/** Whether `token` is a pad launch trading on the venue in WHYPE (direct, or a graduated curve): the one-tx path. */
export async function canAtomicElysium(token: string): Promise<boolean> {
  const cfg = getChain(CHAIN);
  if (Number(cfg.chainId) !== 99901 || !cfg.contracts.bundler) return false;
  try {
    const l = (await readContract(wagmiConfig, { chainId: 99901, address: getAddress(cfg.contracts.launchpad), abi: launchpadAbi, functionName: "getLaunch", args: [getAddress(token)] })) as unknown as { mode: number; graduated: boolean; pool: string; quote: string };
    const onVenue = Number(l.mode) === 0 || l.graduated;
    return BigInt(l.pool) !== 0n && onVenue && l.quote.toLowerCase() === cfg.contracts.weth.toLowerCase();
  } catch { return false; }
}

export async function atomicElysiumBuy(p: {
  token: Address; owner: Address; legs: { address: string; amount: bigint }[]; feeBps: number; slipBps?: number;
  onLeg?: (s: LegResult[]) => void;
}): Promise<LegResult[]> {
  const cfg = getChain(CHAIN);
  const live = p.legs.filter((l) => l.amount > 0n);
  const states: LegResult[] = live.map((l) => ({ address: l.address, phase: "queued" }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  await ensureElysiumNetwork();
  const inTx = Math.min(p.feeBps, IN_TX_MAX_BPS);
  let bought = 0n;
  for (let i = 0; i < live.length; i += ATOMIC_CHUNK) {
    const chunk = live.slice(i, i + ATOMIC_CHUNK);
    const amts = chunk.map((l) => l.amount);
    const recips = chunk.map((l) => getAddress(l.address));
    try {
      const outs = await quoteVenueLegs(CHAIN, p.token, amts);
      if (outs.some((o) => o <= 0n)) throw new Error("a leg is too small to buy anything at this price");
      const mins = outs.map((o) => withSlippage(o, p.slipBps ?? 300));
      chunk.forEach((_, k) => { states[i + k] = { ...states[i + k], phase: "sent", note: "one transaction" }; });
      emit();
      const total = amts.reduce((a, b) => a + b, 0n);
      const r = await bundleChunkMinClient(CHAIN, "bundleBuyV3LPMin", {
        token: p.token, recipients: recips, amounts: amts, minTokensOut: mins, feeBps: inTx,
        value: total + (total * BigInt(inTx)) / 10_000n,
        gas: BigInt(400_000 + 260_000 * recips.length),
      });
      bought += total;
      chunk.forEach((_, k) => { states[i + k] = { ...states[i + k], phase: "done", hash: r.txHash, note: "bought in one transaction" }; });
    } catch (e: any) {
      const why = explainTradeError(e).slice(0, 140);
      chunk.forEach((_, k) => { states[i + k] = { ...states[i + k], phase: "failed", note: why }; });
      for (let k = i + ATOMIC_CHUNK; k < live.length; k++) states[k] = { ...states[k], phase: "skipped", note: "after a failed chunk" };
      emit();
      break;
    }
    emit();
  }
  // the desk's fee beyond the bundler's 1%, on what was bought, to the pad's fee recipient
  const rest = p.feeBps > inTx ? (bought * BigInt(p.feeBps - inTx)) / 10_000n : 0n;
  if (rest > 0n) {
    const to = await readContract(wagmiConfig, { chainId: 99901, address: getAddress(cfg.contracts.launchpad), abi: PAD, functionName: "feeRecipient" });
    const hash: Hex = await sendTransaction(wagmiConfig, { chainId: 99901, account: p.owner, to, value: rest } as never);
    await waitForTransactionReceipt(wagmiConfig, { chainId: 99901, hash, timeout: 300_000 });
  }
  return states;
}
