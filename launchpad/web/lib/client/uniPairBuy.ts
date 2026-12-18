"use client";
// One-click buy of a token launched against a UniPad Uni stock (owner 2026-11-01: "do the one-click buy for paired
// tokens"). The buyer pays USDC: step 1 is UniPad's instant Uni-stock buy (lib/client/mirrorRoute.ts buyInstant, one
// signature, the stock lands in ~5 s), step 2 buys the token with exactly the Uni stock that arrived (tradeClient, the
// same path as paying in the pair directly). If step 1 doesn't deliver at once, nothing else is spent: the buyer keeps
// the Uni stock when it lands (or Relay refunds the USDC) and can finish the buy then.
import { erc20Abi, formatUnits, getAddress, type Address } from "viem";
import { getAccount, readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { mirrorByAddress, mirrorDeploymentFor, type MirrorDeployment, type MirrorStock } from "@/lib/mirrors";
import { buyInstant, followInstantSell, instantQuote, instantSellCalls, instantSellQuote, sellInstant, type RouteStep } from "@/lib/client/mirrorRoute";
import { launchQuoteOf, tradeClient } from "@/lib/client/exec";
import { arcVenueBuyExact, arcVenueSellExact, isArcLauncherToken, planVenueTrade, quoteVenue } from "@/lib/client/arcVenueBuy";
import { sendBatch } from "@/lib/client/batchCalls";
import { getPairBuyer } from "@/lib/client/arcContractsClient";
import { PAIR_BUYER_ABI } from "@/lib/client/pairBuyerDeploy";

/** Instant buys start here (lib/server/mirrorBuyRoute.ts ROUTE_BUY_MIN_USDC). */
import { UNI_PAIR_MIN_USDC } from "@/lib/uniPairMin";
export { UNI_PAIR_MIN_USDC };

export interface UniPair { dep: MirrorDeployment; stock: MirrorStock }

/** The Uni stock a launch is paired with, when it is one (Arc mainnet). */
export async function uniPairOf(chainKey: string, token: string): Promise<UniPair | null> {
  if (chainKey !== "arc-mainnet") return null;
  const q = await launchQuoteOf(chainKey, token);
  const s = q ? mirrorByAddress(q) : null;
  const dep = s ? mirrorDeploymentFor(s.chainId) : null;
  return s && dep ? { dep, stock: s } : null;
}

/** A real quote for the USDC panel, both directions (owner 2026-11-02: "it's always showing 50 usdc" - the panel was
 *  amount x spot price, which ignores price impact, the venue fee, the instant desk's cost, and whether the pool can
 *  fill at all). Buy: the instant desk's guaranteed stock (uniMin) through the pool. Sell: the pool's stock out (net of
 *  the venue fee), less the same 0.5% the sale keeps back (sellForUsdcViaUni), through the instant sell quote. */
export interface PairQuote { out: bigint; stock: bigint; costBps: number }
const QUOTE_ONLY_USER: Address = "0x000000000000000000000000000000000000dEaD";
export async function quotePairUsdc(p: { token: string; pair: UniPair; side: "buy" | "sell"; amount: bigint; user?: Address | null }): Promise<PairQuote> {
  if (p.side === "buy") {
    if (p.amount < UNI_PAIR_MIN_USDC) throw new Error(`Buys start at ${Number(UNI_PAIR_MIN_USDC) / 1e6} USDC.`);
    const iq = await instantQuote({ stock: p.pair.stock, usdcIn: p.amount, user: p.user ?? QUOTE_ONLY_USER });
    const stock = BigInt(iq.uniMin ?? iq.uniOut);
    const v = await quoteVenue({ token: p.token, side: "buy", amountIn: stock });
    return { out: v.out, stock, costBps: Math.max(0, Number(iq.underBps) || 0) };
  }
  const v = await quoteVenue({ token: p.token, side: "sell", amountIn: p.amount });
  const stock = (v.out * 9_950n) / 10_000n;
  const sq = await instantSellQuote({ stock: p.pair.stock, amount: stock });
  return { out: sq.usdcOut, stock, costBps: Math.max(0, Number(sq.underBps) || 0) };
}

/** ONE signature (owner 2026-11-02: "3-4 tx to sign"): when the PairBuyIntentFactory is registered and the desk
 *  agrees to deliver to the intent (it echoes `recipient`), the payment is the only prompt - the delivery lands at an
 *  address that can only buy this token for this user (or hand the stock back), and the desk runs it. null = not
 *  available (no factory, the desk didn't take it, not a launcher token): the caller falls back to the two-step buy. */
async function oneSignatureBuy(p: { chainKey: string; token: string; pair: UniPair; usdcIn: bigint; slippageBps?: number; onStep?: (s: UniPairStep) => void }, user: Address):
  Promise<{ status: "bought"; txHash: `0x${string}`; uniSpent: bigint } | { status: "stock-only" | "pending"; note: string } | null> {
  // Everything before the payment may fail quietly (-> the two-step buy); NOTHING after it may: a fallback there
  // would pay a second time.
  const chainId = p.pair.dep.chainId;
  const token = getAddress(p.token);
  const prep = await (async () => {
    const factory = await getPairBuyer();
    if (!/^0x[0-9a-fA-F]{40}$/.test(factory) || p.chainKey !== "arc-mainnet" || !(await isArcLauncherToken(p.token))) return null;
    const q = await quotePairUsdc({ token, pair: p.pair, side: "buy", amount: p.usdcIn, user });
    // the keeper's tip comes off the delivered stock before the buy: the floor is set on what's left
    const tipBps = BigInt(await readContract(wagmiConfig, { chainId, address: factory as Address, abi: PAIR_BUYER_ABI, functionName: "tipBps" }) as number);
    const net = tipBps > 0n ? (await quoteVenue({ token, side: "buy", amountIn: (q.stock * (10_000n - tipBps)) / 10_000n })).out : q.out;
    const slip = BigInt(Math.min(Math.max(p.slippageBps ?? 300, 0), 5_000));
    const minOut = (net * (10_000n - slip)) / 10_000n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
    const intent = (await readContract(wagmiConfig, { chainId, address: factory as Address, abi: PAIR_BUYER_ABI, functionName: "predict", args: [user, token, minOut, deadline] })) as Address;
    const iq = await instantQuote({ stock: p.pair.stock, usdcIn: p.usdcIn, user, pair: { token, minOut, deadline } });
    if (!iq.recipient || getAddress(iq.recipient) !== getAddress(intent)) return null; // the desk didn't take it
    const before = await balanceOf(chainId, token, user);
    return { q, iq, before, minOut, deadline };
  })().catch(() => null);
  if (!prep) return null;
  const { q, iq, before } = prep;
  const r = await buyInstant({ dep: p.pair.dep, stock: p.pair.stock, usdcIn: p.usdcIn, quote: { ...iq, at: Date.now() }, onStep: p.onStep });
  if (r.status !== "delivered") return { status: "pending", note: r.note ?? `Your buy is on its way: the token lands as soon as the ${p.pair.stock.mirrorSymbol} does (or the USDC is refunded).` };
  p.onStep?.("token");
  // the pair-buyer keeper runs the intent right after the delivery (owner 2026-11-02: no manual signing): give it
  // ~20 s; only if it is down does the buyer's own wallet finish it (permissionless, can't be redirected)
  for (let i = 0; i < 40; i++) {
    const now = await balanceOf(chainId, token, user).catch(() => before);
    if (now > before) return { status: "bought", txHash: (r.arcTx ?? r.payTx)!, uniSpent: q.stock };
    await new Promise((res) => setTimeout(res, 500));
  }
  // nobody ran it: the buyer does (permissionless; the intent can only buy this token for them or hand the stock back)
  const factory = (await getPairBuyer()) as Address;
  const hash = await writeContract(wagmiConfig, { chainId, account: user, address: factory, abi: PAIR_BUYER_ABI, functionName: "execute", args: [user, token, prep.minOut, prep.deadline] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") return { status: "pending", note: `Your ${p.pair.stock.mirrorSymbol} was delivered for this buy; finishing it didn't go through. Anyone can finish it, and nothing can redirect it.` };
  const after = await balanceOf(chainId, token, user).catch(() => before);
  if (after > before) return { status: "bought", txHash: hash, uniSpent: q.stock };
  return { status: "stock-only", note: `The buy couldn't fill at your price, so your ${p.pair.stock.mirrorSymbol} was sent to your wallet instead.` };
}

const balanceOf = (chainId: number, token: Address, who: Address) =>
  readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] }) as Promise<bigint>;

export type UniPairStep = RouteStep | "token";

/** Pay `usdcIn` (6 dp) and end up holding the token: Uni stock first, then the token with what arrived. */
export async function buyWithUsdcViaUni(p: {
  chainKey: string; token: string; pair: UniPair; usdcIn: bigint; slippageBps?: number; onStep?: (s: UniPairStep) => void;
}): Promise<{ status: "bought"; txHash: `0x${string}`; uniSpent: bigint } | { status: "stock-only" | "pending"; note: string }> {
  if (p.usdcIn < UNI_PAIR_MIN_USDC) throw new Error(`Paying with USDC starts at ${Number(UNI_PAIR_MIN_USDC) / 1e6} USDC (the instant ${p.pair.stock.mirrorSymbol} buy's minimum).`);
  const user = getAccount(wagmiConfig).address;
  if (!user) throw new Error("Connect a wallet.");
  const uni = getAddress(p.pair.stock.token);
  const one = await oneSignatureBuy(p, user);
  if (one) return one;
  const before = await balanceOf(p.pair.dep.chainId, uni, user);
  const r = await buyInstant({ dep: p.pair.dep, stock: p.pair.stock, usdcIn: p.usdcIn, onStep: p.onStep });
  if (r.status !== "delivered") {
    return { status: "pending", note: r.note ?? `Your ${p.pair.stock.mirrorSymbol} is on its way; buy the token with it once it lands (or the USDC is refunded).` };
  }
  // the delivery is final on Arc; read the balance until it shows (an RPC a block behind), at most ~6 s
  let got = 0n;
  for (let i = 0; i < 15 && got === 0n; i++) {
    const now = await balanceOf(p.pair.dep.chainId, uni, user).catch(() => before);
    got = now > before ? now - before : 0n;
    if (got === 0n) await new Promise((res) => setTimeout(res, 400));
  }
  if (got === 0n) return { status: "stock-only", note: `${p.pair.stock.mirrorSymbol} was delivered; finish the buy by paying in ${p.pair.stock.mirrorSymbol}.` };
  p.onStep?.("token");
  try {
    // An Arc launcher token (the Uni-stock Pair launcher) trades on its own PadV4Venue, not a pad router.
    if (p.chainKey === "arc-mainnet" && (await isArcLauncherToken(p.token))) {
      const a = await arcVenueBuyExact({ token: p.token, quote: uni, amountIn: got, slippageBps: p.slippageBps });
      return { status: "bought", txHash: a.txHash, uniSpent: got };
    }
    const t = await tradeClient(p.chainKey, p.token, "buy", formatUnits(got, p.pair.stock.decimals), { slippageBps: p.slippageBps });
    return { status: "bought", txHash: t.txHash as `0x${string}`, uniSpent: got };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    return { status: "stock-only", note: `You hold the ${formatUnits(got, p.pair.stock.decimals)} ${p.pair.stock.mirrorSymbol} bought for this; the token buy didn't go through (${m.slice(0, 120)}). Pay in ${p.pair.stock.mirrorSymbol} to retry.` };
  }
}

/** Sell `amount` raw tokens and end up with USDC: the token for the Uni stock on its own pool, then exactly the stock
 *  that arrived through UniPad's instant sell (USDC lands in ~10-30 s). If the second step doesn't go through, the
 *  seller keeps the Uni stock (sellable any time on /stocks). */
export async function sellForUsdcViaUni(p: {
  token: string; pair: UniPair; amount: bigint; slippageBps?: number; onStep?: (s: UniPairStep) => void;
}): Promise<{ status: "sold"; txHash: `0x${string}`; note?: string } | { status: "stock-only" | "pending"; txHash: `0x${string}`; note: string }> {
  const user = getAccount(wagmiConfig).address;
  if (!user) throw new Error("Connect a wallet.");
  const uni = getAddress(p.pair.stock.token);
  const sym = p.pair.stock.mirrorSymbol;
  // ONE prompt (owner 2026-11-02: "3-4 tx to sign"): approve (first sale only) + token -> stock + the stock's instant
  // sell, as one atomic batch where the wallet batches (else the same calls one by one). The sell's floor IS the
  // amount redeemed, so the batch can't burn stock it didn't get; what the pool pays above it (at most 0.5%, or the
  // slippage if lower) stays with the seller as the stock.
  if (await isArcLauncherToken(p.token)) {
    const slip = BigInt(Math.min(Math.max(p.slippageBps ?? 300, 0), 50));
    const pre = await planVenueTrade({ token: p.token, side: "sell", amountIn: p.amount, slippageBps: p.slippageBps });
    if (getAddress(pre.quote) !== uni) throw new Error("This token's pool is not quoted in that stock.");
    const redeem = (pre.out * (10_000n - slip)) / 10_000n;
    const plan = await planVenueTrade({ token: p.token, side: "sell", amountIn: p.amount, slippageBps: p.slippageBps, minOut: redeem });
    const sale = await instantSellCalls({ dep: p.pair.dep, stock: p.pair.stock, amount: redeem, user: plan.me });
    p.onStep?.("token");
    const txHash = await sendBatch(p.pair.dep.chainId, plan.me, [...plan.calls, ...sale]);
    const r = await followInstantSell({ hash: txHash, onStep: p.onStep });
    if (r.status === "paid" || r.status === "sold") return { status: "sold", txHash };
    return { status: "pending", txHash, note: r.note ?? `USDC for your ${formatUnits(redeem, p.pair.stock.decimals)} ${sym} is on its way.` };
  }
  const before = await balanceOf(p.pair.dep.chainId, uni, user);
  p.onStep?.("token");
  const s = await arcVenueSellExact({ token: p.token, amountIn: p.amount, slippageBps: p.slippageBps });
  if (getAddress(s.quote) !== uni) throw new Error("This token's pool is not quoted in that stock.");
  let got = 0n;
  for (let i = 0; i < 15 && got === 0n; i++) {
    const now = await balanceOf(p.pair.dep.chainId, uni, user).catch(() => before);
    got = now > before ? now - before : 0n;
    if (got === 0n) await new Promise((res) => setTimeout(res, 400));
  }
  const txHash = s.txHash;
  if (got === 0n) return { status: "stock-only", txHash, note: `Sold for ${sym}; sell the ${sym} for USDC on /stocks.` };
  try {
    const r = await sellInstant({ dep: p.pair.dep, stock: p.pair.stock, amount: got, onStep: p.onStep });
    if (r.status === "paid" || r.status === "sold") return { status: "sold", txHash };
    return { status: "pending", txHash, note: r.note ?? `USDC for your ${formatUnits(got, p.pair.stock.decimals)} ${sym} is on its way.` };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    return { status: "stock-only", txHash, note: `You hold ${formatUnits(got, p.pair.stock.decimals)} ${sym} from the sale; the USDC step didn't go through (${m.slice(0, 120)}). Sell it on /stocks.` };
  }
}
