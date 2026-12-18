"use client";
// One-tap trades through UniRouter (lib/fastRouter). Everything a trade needs EXCEPT the signature is read ahead of
// the click and kept warm: the pool key, the router fee, the wallet's allowance, its nonce and the fee market. The
// click then quotes locally (no read), hands the wallet a fully specified tx (gas, fees, nonce: no wallet-side
// estimate), and waits for the receipt. Non-custodial: the user's wallet signs every trade; no key is ever here.
import { readContract, writeContract, waitForTransactionReceipt, estimateFeesPerGas, getTransactionCount, switchChain, getAccount } from "wagmi/actions";
import { erc20Abi, getAddress, parseAbi, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { UNI_ROUTER_ABI, type Route, type ExactOut } from "@/lib/fastRouter/route";

const VENUE_KEY_ABI = parseAbi(["function keyOf(address token) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))"]);

export interface FastPrep {
  key: { fee: number; tickSpacing: number; hooks: Address } | null;
  feeBps: number | null;
  allowance: bigint;
  nonce: number | null;
  maxFeePerGas: bigint | null;
  maxPriorityFeePerGas: bigint | null;
  at: number;
}

/** A single-hop v4 swap through UniRouter measured 130-165k gas on the Arc fork; the limit leaves room for a
 *  hook's fee payout and a cold fee wallet. Unused gas is not charged. */
export const FAST_GAS_LIMIT = 400_000n;
const PREP_TTL_MS = 8_000;
const prepCache = new Map<string, FastPrep>();
const keyCache = new Map<string, FastPrep["key"]>();

/** Read (or refresh) everything ahead of the click. Safe to call often: each piece is cached. */
export async function prepareFast(p: { chainId: number; router: Address; venue: Address | null; token: Address; spend: Address; owner: Address }): Promise<FastPrep> {
  const ck = `${p.chainId}|${p.router}|${p.token}|${p.spend}|${p.owner}`.toLowerCase();
  const hit = prepCache.get(ck);
  if (hit && Date.now() - hit.at < PREP_TTL_MS) return hit;
  const kk = `${p.chainId}|${p.token}`.toLowerCase();
  const [key, feeBps, allowance, nonce, fees] = await Promise.all([
    keyCache.has(kk) || !p.venue
      ? Promise.resolve(keyCache.get(kk) ?? null)
      : readContract(wagmiConfig, { chainId: p.chainId, address: p.venue, abi: VENUE_KEY_ABI, functionName: "keyOf", args: [p.token] })
          .then((k) => { const v = { fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) }; keyCache.set(kk, v); return v; })
          .catch(() => null),
    readContract(wagmiConfig, { chainId: p.chainId, address: p.router, abi: UNI_ROUTER_ABI, functionName: "feeBps" }).then(Number).catch(() => null),
    readContract(wagmiConfig, { chainId: p.chainId, address: p.spend, abi: erc20Abi, functionName: "allowance", args: [p.owner, p.router] }).catch(() => 0n),
    getTransactionCount(wagmiConfig, { chainId: p.chainId, address: p.owner, blockTag: "pending" }).catch(() => null),
    estimateFeesPerGas(wagmiConfig, { chainId: p.chainId }).catch(() => null),
  ]);
  const prep: FastPrep = {
    key, feeBps, allowance, nonce,
    // headroom on the base fee: a tx that must not wait a block for its fee to clear
    maxFeePerGas: fees?.maxFeePerGas ? (fees.maxFeePerGas * 3n) / 2n : null,
    maxPriorityFeePerGas: fees?.maxPriorityFeePerGas ?? null,
    at: Date.now(),
  };
  prepCache.set(ck, prep);
  return prep;
}

/** Drop the cached prep after a trade (the nonce and allowance just changed). */
export function invalidateFast(owner: Address) {
  for (const k of [...prepCache.keys()]) if (k.endsWith(owner.toLowerCase())) prepCache.delete(k);
}

export interface FastTimings { clickToPromptMs: number; signMs: number; confirmMs: number }

/** Sign and send a prepared route. The approval (first trade only, max, to UniRouter) is the one extra prompt. */
export async function sendFast(p: { chainId: number; router: Address; route: Route; prep: FastPrep; onStage?: (s: string) => void }): Promise<{ hash: Hex; timings: FastTimings }> {
  const t0 = performance.now();
  const acct = getAccount(wagmiConfig);
  const owner = acct.address;
  if (!owner) throw new Error("Connect a wallet first.");
  if (acct.chainId !== p.chainId && acct.connector) await switchChain(wagmiConfig, { chainId: p.chainId, connector: acct.connector });
  const tin = p.route.tokenIn;
  let nonce = p.prep.nonce ?? undefined;
  if (p.prep.allowance < p.route.amountIn) {
    // Exactly this trade's amount (audit R5T-2): UniRouter's admin can allow new call targets, so a standing unlimited
    // approval would be exposed to that key for good; an exact one is spent by this trade.
    p.onStage?.("Approve this amount for UniRouter in your wallet…");
    const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: owner, address: tin, abi: erc20Abi, functionName: "approve", args: [p.router, p.route.amountIn] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    if (rc.status !== "success") throw new Error("The approval reverted.");
    nonce = nonce === undefined ? undefined : nonce + 1;
  }
  if (p.route.deadline <= BigInt(Math.floor(Date.now() / 1000))) throw new Error("The quote expired. Tap again.");
  p.onStage?.("Confirm in your wallet…");
  const tPrompt = performance.now();
  const fees = p.prep.maxFeePerGas && p.prep.maxPriorityFeePerGas
    ? { maxFeePerGas: p.prep.maxFeePerGas, maxPriorityFeePerGas: p.prep.maxPriorityFeePerGas }
    : {};
  const hash = await writeContract(wagmiConfig, {
    chainId: p.chainId, account: owner, address: p.router, abi: UNI_ROUTER_ABI, functionName: "swap", args: [p.route],
    gas: FAST_GAS_LIMIT, ...fees, ...(nonce !== undefined ? { nonce } : {}),
  });
  const tSigned = performance.now();
  p.onStage?.("Waiting for the fill…");
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
  invalidateFast(owner);
  if (rc.status !== "success") throw new Error("The trade reverted (price moved past the slippage limit, or the pool changed). Nothing was spent but gas.");
  return { hash, timings: { clickToPromptMs: Math.round(tPrompt - t0), signMs: Math.round(tSigned - tPrompt), confirmMs: Math.round(performance.now() - tSigned) } };
}

/** Sign and send a prepared exact-OUTPUT buy (UniRouter.swapExactOut). Same shape as sendFast, but the wallet approves
 *  and spends UP TO `e.maxIn` USDC for exactly `e.amountOut` tokens; UniRouter refunds the unspent input. This is the
 *  buy shape that keeps the platform fee in USDC (the hook takes its fee on the unspecified = USDC input side). */
export async function sendFastExactOut(p: { chainId: number; router: Address; exactOut: ExactOut; prep: FastPrep; onStage?: (s: string) => void }): Promise<{ hash: Hex; timings: FastTimings }> {
  const t0 = performance.now();
  const acct = getAccount(wagmiConfig);
  const owner = acct.address;
  if (!owner) throw new Error("Connect a wallet first.");
  if (acct.chainId !== p.chainId && acct.connector) await switchChain(wagmiConfig, { chainId: p.chainId, connector: acct.connector });
  const tin = p.exactOut.tokenIn;
  let nonce = p.prep.nonce ?? undefined;
  if (p.prep.allowance < p.exactOut.maxIn) {
    p.onStage?.("Approve this amount for UniRouter in your wallet…");
    const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: owner, address: tin, abi: erc20Abi, functionName: "approve", args: [p.router, p.exactOut.maxIn] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    if (rc.status !== "success") throw new Error("The approval reverted.");
    nonce = nonce === undefined ? undefined : nonce + 1;
  }
  if (p.exactOut.deadline <= BigInt(Math.floor(Date.now() / 1000))) throw new Error("The quote expired. Tap again.");
  p.onStage?.("Confirm in your wallet…");
  const tPrompt = performance.now();
  const fees = p.prep.maxFeePerGas && p.prep.maxPriorityFeePerGas
    ? { maxFeePerGas: p.prep.maxFeePerGas, maxPriorityFeePerGas: p.prep.maxPriorityFeePerGas }
    : {};
  const hash = await writeContract(wagmiConfig, {
    chainId: p.chainId, account: owner, address: p.router, abi: UNI_ROUTER_ABI, functionName: "swapExactOut", args: [p.exactOut],
    gas: FAST_GAS_LIMIT, ...fees, ...(nonce !== undefined ? { nonce } : {}),
  });
  const tSigned = performance.now();
  p.onStage?.("Waiting for the fill…");
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
  invalidateFast(owner);
  if (rc.status !== "success") throw new Error("The trade reverted (price moved past the limit, or the pool changed). Nothing was spent but gas.");
  return { hash, timings: { clickToPromptMs: Math.round(tPrompt - t0), signMs: Math.round(tSigned - tPrompt), confirmMs: Math.round(performance.now() - tSigned) } };
}

export function isAddress(v: string | null | undefined): v is Address {
  return !!v && /^0x[0-9a-fA-F]{40}$/.test(v);
}
