"use client";
// Stellar pieces of the multi-wallet bundle buy, shared by the launch form (create_bundle + the
// follow-ups) and the market page (post-launch bulk buy): burner generation, the recipient check,
// the live projection and the follow-up chunk runner. The editor itself is the chain-agnostic
// components/bundle/BundleWallets.tsx. The app's 0.3% fee on bundled legs (lib/stellar/appFee.ts):
// on atomic-app-fee pads every leg pays it inside its own bundle transaction (`appFeeBps`); on
// earlier pads it is paid by payStellarAppFee once the bundle's transactions are confirmed.
import { useMemo } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import type { StellarConfig } from "@/lib/chains";
import { formatAmount, runBundleChunks, supplyShares, withSlippage, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import type { BundleProjection } from "@/components/bundle/BundleWallets";
import { bundleProblem, quoteLegs, recipientProblem, type LegQuotes } from "@/lib/stellar/bundle";
import { isAccountId, isContractId } from "@/lib/stellar/codec";
import { TOTAL_SUPPLY, type CurveState } from "@/lib/stellar/curve";
import { bundleBuyArgs, explain, prepareInvoke, quoteBuyOnChain, readMarket, submitSigned } from "@/lib/stellar/pad";
import { bundleLegsAppFee, feeTransferArgs, stellarFeeRecipient } from "@/lib/stellar/appFee";
import { APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { rpcFor } from "@/lib/stellar/rpc";
import { walletSign, type StellarWalletState } from "@/lib/stellar/wallet";

/** A fresh burner: G… address + S… secret seed (stable module-level function for the editor). */
export function stellarBurner(): { address: string; secret: string } {
  const kp = Keypair.random();
  return { address: kp.publicKey(), secret: kp.secret() };
}
/** G… accounts and C… contracts with a valid checksum (muxed M… addresses are not accepted). */
export const isStellarRecipient = (a: string) => isAccountId(a) || isContractId(a);

/** % of supply per wallet from quotes, plus the reason the bundle cannot go as it stands. */
export function useStellarProjection(wallets: BundleWallet[], quote: (amounts: bigint[]) => (LegQuotes & { devTokens?: bigint }) | null, padId: string, extraNote?: string): BundleProjection | null {
  return useMemo(() => {
    if (!wallets.length) return null;
    const bad = wallets.map((w) => recipientProblem(w.address, padId)).find((x) => x);
    let q: (LegQuotes & { devTokens?: bigint }) | null = null;
    try {
      q = quote(wallets.map((w) => w.amount));
    } catch (e) {
      return { pct: wallets.map(() => null), totalPct: null, error: e instanceof Error ? e.message : String(e) };
    }
    if (!q) return null;
    const problem = bad ?? bundleProblem(q, wallets.length);
    const { pct, totalPct } = supplyShares(q.tokens, TOTAL_SUPPLY);
    return {
      pct: wallets.map((_, i) => (i < pct.length ? pct[i] : null)),
      totalPct: q.graduatesAt === null ? totalPct : null,
      note: [extraNote, q.devTokens ? `Your opening buy: ${(Number((q.devTokens * 10_000_000n) / TOTAL_SUPPLY) / 100_000).toFixed(3)}% of supply.` : ""].filter(Boolean).join(" "),
      error: problem,
    };
  }, [wallets, quote, padId, extraNote]);
}

/**
 * Run follow-up `bundle_buy` chunks in order (shared stop-on-first-failure runner). Each chunk is
 * re-quoted on the live market right before it is built (the pad's own quote_buy must agree with
 * the model for its first leg), every leg carries its slippage minimum, the wallet signs, and
 * what each recipient received is read from the chunk's Trade events.
 */
export async function runStellarChunks(opts: {
  cfg: StellarConfig;
  signer: ReturnType<StellarWalletState["capture"]>;
  token: string;
  wallets: BundleWallet[];
  progress: ChunkProgress[];
  slipBps: number;
  onUpdate: (p: ChunkProgress[]) => void;
  /** Filled with each sent leg's quote (wallet index -> tokens), to compare with what arrived. */
  quoted?: Map<number, bigint>;
  /** Atomic-app-fee pads: the app fee each leg pays inside the chunk (null: earlier pad, paid after). */
  appFeeBps?: number | null;
}) {
  const { cfg, signer, token, wallets, slipBps } = opts;
  const appFeeBps = opts.appFeeBps ?? null;
  const rpc = rpcFor(cfg);
  return runBundleChunks(opts.progress, async (chunk, setStatus) => {
    try {
      const view = await readMarket(rpc, cfg, token);
      if (!view) throw new Error("The market could not be read.");
      if (view.market.graduated) throw new Error("The market graduated: buy on Soroswap instead.");
      const legs = chunk.wallets.map((i) => wallets[i]);
      const amounts = legs.map((w) => w.amount);
      const q = quoteLegs(view.market as CurveState, amounts, BigInt(appFeeBps ?? 0));
      const problem = bundleProblem(q, legs.length);
      if (problem) throw new Error(problem.replace(/^Wallet (\d+)/, (_, n) => `Wallet ${chunk.wallets[Number(n) - 1] + 1}`));
      const onchain = await quoteBuyOnChain(rpc, cfg, token, amounts[0], appFeeBps);
      if (onchain.tokensOut !== q.tokens[0]) throw new Error("The pad's quote disagrees with this page's curve. Nothing was sent; reload and try again.");
      const prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "bundle_buy", bundleBuyArgs(signer.address, token, {
        recipients: legs.map((w) => w.address), xlmIn: amounts, minTokensOut: q.tokens.map((t) => withSlippage(t, slipBps)),
      }, appFeeBps));
      q.tokens.forEach((t, k) => opts.quoted?.set(chunk.wallets[k], t));
      setStatus("signing");
      const signed = await walletSign(signer, cfg, prepared);
      setStatus("confirming");
      const ex = await submitSigned(rpc, cfg, signed, prepared.hash);
      const trades = ex.padEvents.filter((e) => e.kind === "trade" && e.token === token && e.isBuy);
      const received = trades.length === legs.length ? trades.map((e) => (e.kind === "trade" ? e.tokens : 0n)) : undefined;
      return { tx: ex.hash, received };
    } catch (e) {
      throw new Error(explain(e, cfg, "trade"));
    }
  }, opts.onUpdate);
}

/** "12 of 12 wallets got exactly their quote" style summary from finished chunks. */
export function filledSummary(progress: ChunkProgress[], quoted: Map<number, bigint> | null, decimals = 7): string {
  let filled = 0;
  let exact = 0;
  let tokens = 0n;
  for (const c of progress) {
    if (c.status !== "done") continue;
    filled += c.wallets.length;
    c.received?.forEach((r, k) => {
      tokens += r;
      if (quoted?.get(c.wallets[k]) === r) exact++;
    });
  }
  return `${filled} wallet${filled === 1 ? "" : "s"} filled (${formatAmount(tokens, decimals, 0)} tokens)${quoted ? `, ${exact} at exactly the quote` : ""}.`;
}

/** The XLM the confirmed chunks' legs spent (a bundle never completes the curve, so each leg
 *  spends its offer), with their recipients, for the app fee. */
export function filledLegs(progress: ChunkProgress[], wallets: BundleWallet[]): { spent: bigint[]; recipients: string[] } {
  const spent: bigint[] = [];
  const recipients: string[] = [];
  for (const c of progress) {
    if (c.status !== "done") continue;
    for (const i of c.wallets) { spent.push(wallets[i].amount); recipients.push(wallets[i].address); }
  }
  return { spent, recipients };
}

/**
 * Pay the app fee: the native XLM token's `transfer(signer, treasury, amount)`, simulated, signed
 * and confirmed like any other call. `treasury` must come from a live read of the market; an
 * unusable one or a zero fee sends nothing. Call it only AFTER the trade it belongs to is
 * confirmed. Returns the fee paid (0n when none was due); throws with a plain sentence on failure.
 */
export async function payStellarAppFee(cfg: StellarConfig, signer: ReturnType<StellarWalletState["capture"]>, treasury: string | null | undefined, amount: bigint, onStage?: (s: string) => void): Promise<bigint> {
  const to = stellarFeeRecipient(treasury);
  if (!to || amount <= 0n) return 0n;
  const rpc = rpcFor(cfg);
  try {
    const prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.xlmSac, "transfer", feeTransferArgs(signer.address, to, amount));
    onStage?.(`App fee ${APP_SWAP_FEE_LABEL}: confirm the ${formatAmount(amount, 7, 7)} XLM transfer in your wallet…`);
    const signed = await walletSign(signer, cfg, prepared);
    await submitSigned(rpc, cfg, signed, prepared.hash);
    return amount;
  } catch (e) {
    throw new Error(`The ${APP_SWAP_FEE_LABEL} app fee (${formatAmount(amount, 7, 7)} XLM) was not sent: ${explain(e, cfg, "trade")}`);
  }
}

/** The app fee for the bundled legs of `progress` (payer's own wallet exempt), paid to the market's
 *  treasury read live. Returns an error sentence, or "" when paid or nothing was due. */
export async function payStellarBundleFee(cfg: StellarConfig, signer: ReturnType<StellarWalletState["capture"]>, token: string, legs: { spent: bigint[]; recipients: string[] }, onStage?: (s: string) => void): Promise<string> {
  const { fee } = bundleLegsAppFee(legs.spent, legs.recipients, signer.address);
  if (fee <= 0n) return "";
  let treasury: string | null = null;
  try { treasury = (await readMarket(rpcFor(cfg), cfg, token))?.market.treasury ?? null; } catch { treasury = null; }
  try {
    await payStellarAppFee(cfg, signer, treasury, fee, onStage);
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
