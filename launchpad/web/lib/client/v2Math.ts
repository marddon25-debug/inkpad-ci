/**
 * The arithmetic that makes a trade on a GRADUATED v2 pair land, isolated here so it can be
 * executed outside the browser.
 *
 * It is three lines of bigint, and it is in its own file for one reason: R1's failure mode is
 * silent by construction. Get the tax on the wrong leg and nothing throws, nothing typechecks
 * differently, and no unit of ours notices - the user's own slippage tolerance rejects their
 * own trade, on a real chain, with a router error that reads as "the app is broken". Nothing
 * in `exec.ts` can be reached from a test runner (it imports wagmi and the Next alias graph),
 * so the numbers were unprovable while they lived there. This module imports NOTHING, which
 * is what lets `contracts/script/prove-app-v2-path.mjs` compile it with the app's own tsc and
 * run the app's own functions against PancakeSwap's real router on a forked BNB Chain.
 *
 * ── THE RATE IS `totalFeeBps()`, NOT `currentTaxBps()` ───────────────────────────────
 * READ THIS BEFORE PASSING ANYTHING IN. A graduated `LaunchToken` takes TWO cuts off every
 * taxed leg, not one (`LaunchToken._levy`): the creator tax at `currentTaxBps()` AND the
 * platform's per-leg fee at `platformFeeBps()`. `LaunchToken.totalFeeBps()` is the sum, it
 * exists for exactly this call, and it is the only correct argument to any function here.
 *
 * Netting only the creator tax is not a rounding error, it is R1 again wearing a different
 * number: the app credits the pair a LARGER input than the pair will actually receive (or
 * expects a larger payout than the wallet will actually get), so `minOut` sits above the true
 * fill by the platform fee and is unreachable at ANY tolerance below it. At the shipped 10 bps
 * that reverts every sell signed under a 0.1% setting, and the two BSC-fork tests that put the
 * app's own numbers through PancakeSwap's real router fail by exactly that margin:
 *   sell    889,442,198,153,836,345 filled vs    890,295,720,009,376,806 quoted
 *   buy  20,820,283,412,058,905,251,458,739 filled vs 20,842,456,237,843,845,512,642,401 quoted
 * The parameter is named `feeBps` and not `taxBps` for this reason: the old name is what made
 * handing it the creator tax read correctly at every call site.
 *
 * ── WHY THE TWO SIDES ARE NOT SYMMETRIC ──────────────────────────────────────────────
 * A graduated `LaunchToken` levies on any transfer with the pair on exactly one end
 * (`LaunchToken._update`, armed by `Launchpad._graduateV2`). So:
 *
 *   SELL - the levy is taken on the way IN. The pair never sees the gross; it is credited
 *          `amountIn` net of the levy and prices the swap off that. The quote therefore has to
 *          be `getAmountsOut(NET)`. Quoting the gross over-states the fill by the rate, and no
 *          slippage tolerance smaller than the rate can absorb it: every sell reverts with
 *          INSUFFICIENT_OUTPUT_AMOUNT at the user's own setting.
 *   BUY  - the pair pays out its full quote and the levy is taken out of the transfer to the
 *          buyer. The quote is `getAmountsOut(GROSS)` with the rate applied to the OUTPUT.
 *
 * Both are EXACT rather than estimates. A pair is one constant-product curve with no ticks to
 * walk off, so `getAmountsOut` of what the pair actually receives is what it will actually
 * pay, to the wei, at that block.
 *
 * ── WHY A QUOTE-TIME RATE IS SAFE TO BIND A minOut TO ────────────────────────────────
 * TWO properties, and the argument that used to sit here had only the first:
 *
 *   1. `currentTaxBps` only ever falls. The time axis steps down, the sales and count axes
 *      decay linearly, and none of them runs backwards.
 *   2. `platformFeeBps` cannot move AT ALL on a token that already exists. `setPolicy` is
 *      one-shot (`platformRecipient != 0` is the flag) and has no other writer, so a pad that
 *      changes its own default moves the fee for FUTURE launches only.
 *
 * Their SUM is therefore monotone non-increasing as well, and that is what makes a
 * `totalFeeBps()` read at quote time safe to sign against: it can only be too HIGH by the time
 * the transaction lands, which makes the fill larger than quoted, never smaller.
 *
 * The old comment reached that conclusion from (1) alone. That was not a weaker argument for
 * the same claim, it was an argument about a DIFFERENT rate - and asserting the monotonicity of
 * `currentTaxBps` as THE safety property is exactly what made netting `currentTaxBps` look
 * justified. Monotonicity was never the defect; netting a rate short by a whole fee was.
 *
 * ── ROUNDING, AND WHICH WAY IT LEANS ─────────────────────────────────────────────────
 * The token floors the two cuts SEPARATELY (`value*tax/10000` and `value*platform/10000`) and
 * subtracts both; `netOfTax` floors the SUM once. `floor(a) + floor(b) <= floor(a + b)`, so the
 * counterparty is credited at least what is quoted here and never less - the quote can be under
 * by at most one wei, in the only direction a `minOut` can always clear.
 */

/** `value` less `feeBps` of it, floored - the same integer arithmetic the token performs
 *  (`cut = value * bps / 10000`, and the counterparty receives `value - cut`).
 *  @param feeBps the TOTAL levy on the leg: `LaunchToken.totalFeeBps()`. See the header. */
export function netOfTax(value: bigint, feeBps: bigint): bigint {
  if (value <= 0n || feeBps <= 0n) return value > 0n ? value : 0n;
  return value - (value * feeBps) / 10000n;
}

/** What the PAIR is credited by a sell of `amountIn` - the number `getAmountsOut` must be
 *  asked about. This is the whole of R1 on the sell side.
 *  @param feeBps `LaunchToken.totalFeeBps()`: creator tax PLUS platform fee, never one alone. */
export function v2SellPairInput(amountIn: bigint, feeBps: bigint): bigint {
  return netOfTax(amountIn, feeBps);
}

/** What the BUYER receives, given the pair's own (pre-levy) quote for their input.
 *  @param feeBps `LaunchToken.totalFeeBps()`: creator tax PLUS platform fee, never one alone. */
export function v2BuyReceived(pairQuoteOut: bigint, feeBps: bigint): bigint {
  return netOfTax(pairQuoteOut, feeBps);
}

/** The floor a trade is signed with. Shared by every venue, so a change here moves them all
 *  together. `slippageBps` is expected pre-clamped by the caller (`clampSlippageBps`). */
export function applySlippageBps(expectedOut: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.max(0, Math.min(10000, Math.trunc(slippageBps))));
  return (expectedOut * (10000n - bps)) / 10000n;
}
