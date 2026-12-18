// The browser side of "pay with STRK and other coins" for S- stock buys (lib/starknet/stockPayCoin.ts holds the rules).
// It asks the app's swap planner for a coin -> Starknet USDC swap sized to cover the order, and, for the swap that is
// signed, checks every call against this browser's own list of swap contracts and fee wallets (never a server answer).
import { postJson, rawToDecimal } from "@/lib/client/starknetTx";
import { starkpadSignPolicy } from "@/lib/client/virtualSignPolicy";
import { PAY_USDC, checkPaySwap, guessFromProbe, guessIn, probeIn, sizePayIn, type PayCoin, type PaySwapChecked, type SnCallLike, type SwapFigures } from "@/lib/starknet/stockPayCoin";

interface PlanWire { calls: SnCallLike[]; sell: { amount: string }; buy: { expected: string; minimum: string }; platformFee?: { amount: string; on: "input" | "output" } | null }
export interface PaySwap extends SwapFigures { coin: PayCoin; calls: SnCallLike[]; feeRaw: bigint; feeOn: "input" | "output" | null }

/** The planner's refusals, in plain words (no venue names on screen). A passing one keeps the stock box's wording for
 *  "busy" so it is retried quietly like a stock quote. */
export function plainSwapError(e: unknown, sym: string): Error {
  const m = e instanceof Error ? e.message : String(e ?? "");
  if (/slow down|429|busy|timed out|try again|rate/i.test(m)) return new Error("Prices are busy right now: try again in a few seconds.");
  if (/no route|no liquidity|nothing to sell|can't be swapped|not enough liquidity/i.test(m)) return new Error(`${sym} can't be swapped to USDC right now. Pay with USDC or another coin.`);
  if (/balance|insufficient|exceeds/i.test(m)) return new Error(`Not enough ${sym}.`);
  return new Error(`No ${sym} price right now. Try again in a moment, or pay with USDC.`);
}

async function planOnce(coin: PayCoin, buyer: string, inRaw: bigint, slipBps: number, quoteOnly: boolean): Promise<PaySwap> {
  let p: PlanWire;
  try {
    p = await postJson<PlanWire>("/api/starknet/swap", { taker: buyer, sell: coin.token, buy: PAY_USDC, amount: rawToDecimal(inRaw, coin.decimals), slippageBps: slipBps, ...(quoteOnly ? { quoteOnly: true } : {}) });
  } catch (e) { throw plainSwapError(e, coin.symbol); }
  let fig: { inRaw: bigint; expected: bigint; minimum: bigint; feeRaw: bigint };
  try {
    fig = { inRaw: BigInt(p.sell.amount), expected: BigInt(p.buy.expected), minimum: BigInt(p.buy.minimum), feeRaw: p.platformFee ? BigInt(p.platformFee.amount) : 0n };
  } catch { throw plainSwapError(null, coin.symbol); }
  return { coin, calls: Array.isArray(p.calls) ? p.calls : [], ...fig, feeOn: p.platformFee?.on ?? null };
}

/**
 * A swap of `coin` that delivers at least `need6` Starknet USDC to `buyer`. `quoteOnly`: the figures for the quote on
 * screen (nothing to sign). Otherwise the plan to sign, sized again from `start` (the quote's input) and checked: it
 * may spend at most `maxIn` (the amount shown, or the spendable balance).
 */
export async function payCoinSwap(o: { coin: PayCoin; buyer: string; need6: bigint; slipBps: number; priceUsd?: number | null; start?: bigint | null; maxIn?: bigint | null; quoteOnly: boolean }): Promise<PaySwap & { checked?: PaySwapChecked }> {
  let first = o.start && o.start > 0n ? o.start : guessIn(o.need6, o.coin, o.priceUsd, o.slipBps);
  if (!first) {
    // no dollar price from the wallet read (e.g. the wallet doesn't hold the coin): a small reference swap gives the rate
    const ref = await planOnce(o.coin, o.buyer, probeIn(o.coin), o.slipBps, true);
    first = guessFromProbe(o.need6, ref.inRaw, ref.expected, o.slipBps);
  }
  if (!first) throw new Error(`No ${o.coin.symbol} price right now. Try again in a moment, or pay with USDC.`);
  const s = await sizePayIn(o.need6, first, (inRaw) => planOnce(o.coin, o.buyer, inRaw, o.slipBps, o.quoteOnly));
  if (o.quoteOnly) return s;
  const maxIn = o.maxIn && o.maxIn > 0n ? o.maxIn : s.inRaw;
  if (s.inRaw > maxIn) throw new Error(`Not enough ${o.coin.symbol} for this buy at the current price.`);
  const policy = starkpadSignPolicy(o.buyer);
  const checked = checkPaySwap(s.calls, { buyer: o.buyer, coin: o.coin, maxIn, need: o.need6, contracts: policy.contracts, feeRecipients: policy.feeRecipients });
  return { ...s, checked };
}
