"use client";
// Trade a mirror on Arc through MirrorDesk (lib/mirrors.ts): buy with USDC or sell for USDC at a
// signed 60 s quote, both legs in ONE transaction. Approvals happen BEFORE the quote is fetched,
// so a slow wallet can't expire it; the fill is simulated before it is sent, and refused if the
// quote is worse than the caller's floor (the preview the user agreed to, less a tolerance).
import { BaseError, ContractFunctionRevertedError, erc20Abi, getAddress, type Address, type Hex } from "viem";
import { getAccount, readContract, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { MIRROR_DESK_ERRORS, mirrorDeploymentFor, mirrorDeskAbi, usdcLegForBudget, type MirrorStock } from "@/lib/mirrors";

export interface MirrorQuote {
  quote: { user: string; token: string; buy: boolean; mirrorAmount: string; usdcAmount: string; feeBps: number; expiry: string; nonce: string };
  /** null on a preview (a price to show; nothing can fill it). */
  signature: Hex | null;
  desk: string;
  chainId: number;
  fee: string;
  feeBps: number;
  spreadBps: number;
  routeAmount: string;
  testnet: boolean;
}

export async function fetchMirrorQuote(p: {
  chainId: number;
  user: string;
  token: string;
  side: "buy" | "sell";
  /** buy: the USDC leg (fee excluded), 6 dp raw */
  usdcAmount?: bigint;
  /** sell: mirror raw units */
  mirrorAmount?: bigint;
  preview?: boolean;
}): Promise<MirrorQuote> {
  const r = await fetch(withBase("/api/mirror/quote"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chainId: p.chainId, user: p.user, token: p.token, side: p.side, preview: p.preview === true,
      ...(p.usdcAmount !== undefined ? { usdcAmount: p.usdcAmount.toString() } : {}),
      ...(p.mirrorAmount !== undefined ? { mirrorAmount: p.mirrorAmount.toString() } : {}),
    }),
    cache: "no-store",
  });
  const j = (await r.json().catch(() => ({}))) as MirrorQuote & { error?: string };
  if (!r.ok || j.error) throw new Error(j.error || `Quote failed (${r.status}).`);
  return j;
}

export interface DeskState {
  attested: boolean;
  feeBps: number;
  halted: boolean;
  /** This mirror trades without attestation (no issuer holder restriction). */
  open: boolean;
}

export async function deskState(chainId: number, user: string, token: string): Promise<DeskState> {
  const dep = mirrorDeploymentFor(chainId);
  if (!dep) throw new Error("No mirrors on this chain.");
  const [attested, feeBps, halted, open] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: dep.desk, abi: mirrorDeskAbi, functionName: "attested", args: [getAddress(user)] }),
    readContract(wagmiConfig, { chainId, address: dep.desk, abi: mirrorDeskAbi, functionName: "feeBps" }),
    readContract(wagmiConfig, { chainId, address: dep.desk, abi: mirrorDeskAbi, functionName: "halted" }),
    readContract(wagmiConfig, { chainId, address: dep.desk, abi: mirrorDeskAbi, functionName: "open", args: [getAddress(token)] }),
  ]);
  return { attested, feeBps: Number(feeBps), halted, open };
}

/** A revert as words (desk/token errors by name), else the wallet's or RPC's own short message. */
export function deskErrorText(e: unknown): string {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const name = rev?.data?.errorName;
    if (name && MIRROR_DESK_ERRORS[name]) return MIRROR_DESK_ERRORS[name];
    if (/user (rejected|denied)/i.test(e.message)) return "You cancelled in your wallet.";
    return e.shortMessage || e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

export type TradeStep = "switch" | "attest" | "approve" | "quote" | "fill" | "done";

export interface TradeResult {
  hash: Hex;
  mirrorAmount: bigint;
  /** buy: USDC paid incl. fee; sell: USDC received net of fee (both 6 dp raw). */
  usdc: bigint;
  fee: bigint;
}

async function ensureChain(chainId: number): Promise<Address> {
  const acct = getAccount(wagmiConfig);
  if (!acct.address || !acct.connector) throw new Error("Connect a wallet first.");
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  return getAddress(acct.address);
}

/** Prepare to trade: right chain, desk open, attested when this mirror needs it. `attest` must be
 *  true only when the user has just confirmed the eligibility statement in the UI. */
export async function prepareMirrorTrade(p: { chainId: number; stock: MirrorStock; attest: boolean; onStep?: (s: TradeStep) => void }): Promise<{ user: Address; state: DeskState }> {
  const dep = mirrorDeploymentFor(p.chainId);
  if (!dep) throw new Error("No mirrors on this chain.");
  p.onStep?.("switch");
  const user = await ensureChain(p.chainId);
  const state = await deskState(p.chainId, user, p.stock.token);
  if (state.halted) throw new Error(MIRROR_DESK_ERRORS.DeskHalted);
  if (!state.open && !state.attested) {
    if (!p.attest) throw new Error(MIRROR_DESK_ERRORS.NotAttested);
    p.onStep?.("attest");
    const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: user, address: dep.desk, abi: mirrorDeskAbi, functionName: "attest" });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    if (rc.status !== "success") throw new Error(`The attestation reverted: ${h}`);
    state.attested = true;
  }
  return { user, state };
}

async function approveAtLeast(chainId: number, user: Address, token: Address, spender: Address, amount: bigint, onStep?: (s: TradeStep) => void) {
  const allowance = await readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "allowance", args: [user, spender] });
  if (allowance >= amount) return;
  onStep?.("approve");
  const h = await writeContract(wagmiConfig, { chainId, account: user, address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
  if (rc.status !== "success") throw new Error(`The approval reverted: ${h}`);
}

/**
 * Buy: spend at most `budget` USDC (fee included) and receive at least `minOut` mirror units.
 * Sell: sell `amount` mirror units and receive at least `minOut` USDC (net of fee).
 * Call prepareMirrorTrade first.
 */
export async function tradeMirror(p: {
  chainId: number;
  stock: MirrorStock;
  side: "buy" | "sell";
  /** buy: USDC budget incl. fee (6 dp raw); sell: mirror raw units */
  amount: bigint;
  minOut: bigint;
  user: Address;
  feeBps: number;
  onStep?: (s: TradeStep) => void;
}): Promise<TradeResult> {
  const dep = mirrorDeploymentFor(p.chainId);
  if (!dep) throw new Error("No mirrors on this chain.");
  const buy = p.side === "buy";
  // Approve first: the quote clock starts only after the wallet has done its slow part.
  if (buy) await approveAtLeast(p.chainId, p.user, dep.usdc, dep.desk, p.amount, p.onStep);
  else await approveAtLeast(p.chainId, p.user, p.stock.token, dep.desk, p.amount, p.onStep);

  p.onStep?.("quote");
  const q = await fetchMirrorQuote(
    buy
      ? { chainId: p.chainId, user: p.user, token: p.stock.token, side: "buy", usdcAmount: usdcLegForBudget(p.amount, p.feeBps) }
      : { chainId: p.chainId, user: p.user, token: p.stock.token, side: "sell", mirrorAmount: p.amount },
  );
  const mirrorAmount = BigInt(q.quote.mirrorAmount);
  const usdcAmount = BigInt(q.quote.usdcAmount);
  const fee = BigInt(q.fee);
  if (
    !q.signature || getAddress(q.desk) !== getAddress(dep.desk) || getAddress(q.quote.user) !== p.user ||
    getAddress(q.quote.token) !== getAddress(p.stock.token) || q.quote.buy !== buy || q.quote.feeBps !== p.feeBps
  ) throw new Error("The quote didn't check out - nothing was sent.");
  if (buy && usdcAmount + fee > p.amount) throw new Error("The quote asks for more than your amount - nothing was sent.");
  if (!buy && mirrorAmount !== p.amount) throw new Error("The quote is for a different amount - nothing was sent.");
  const out = buy ? mirrorAmount : usdcAmount - fee;
  if (out < p.minOut) throw new Error("The price moved past your limit since the preview - nothing was sent. Try again.");

  p.onStep?.("fill");
  const tuple = {
    user: p.user,
    token: getAddress(q.quote.token) as Address,
    buy,
    mirrorAmount,
    usdcAmount,
    feeBps: q.quote.feeBps,
    expiry: BigInt(q.quote.expiry),
    nonce: BigInt(q.quote.nonce),
  };
  await simulateContract(wagmiConfig, { chainId: p.chainId, account: p.user, address: dep.desk, abi: mirrorDeskAbi, functionName: "fill", args: [tuple, q.signature] });
  const hash = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.user, address: dep.desk, abi: mirrorDeskAbi, functionName: "fill", args: [tuple, q.signature] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
  if (rc.status !== "success") throw new Error(`The swap reverted: ${hash}`);
  p.onStep?.("done");
  return { hash, mirrorAmount, usdc: buy ? usdcAmount + fee : usdcAmount - fee, fee };
}

/** USDC (6 dp) in `user`'s wallet on this chain. */
export async function usdcBalance(chainId: number, user: string): Promise<bigint> {
  const dep = mirrorDeploymentFor(chainId);
  if (!dep) return 0n;
  return readContract(wagmiConfig, { chainId, address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [getAddress(user)] });
}

export async function mirrorBalance(chainId: number, token: string, user: string): Promise<bigint> {
  return readContract(wagmiConfig, { chainId, address: getAddress(token), abi: erc20Abi, functionName: "balanceOf", args: [getAddress(user)] });
}
