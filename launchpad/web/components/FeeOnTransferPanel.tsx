"use client";
import type { TokenSummary } from "./TokenCard";
import { Flame } from "./icons";
import { isUnread, UNREAD_ANTISNIPE } from "@/lib/unread";

/**
 * WHAT A ROUTE THAT IS NOT THIS APP DOES TO A TRADE, told to the human.
 *
 * `lib/server/tokenInfo.ts` publishes `tax.feeOnTransferLegs` for machines and derives it from
 * one rule in `LaunchToken._update` - "none" on a curve, "buy" on a v3 pool, "both" on a v2
 * pair (contracts/test/TransferTaxVenue.t.sol is that rule on its own, all four cells). This
 * component is the SAME derivation on the same three venue shapes, so the page and the feed
 * cannot say different things about one launch.
 *
 * It lives outside the page because the page is a hooks-driven client route that cannot be
 * rendered in isolation, and a panel nothing can render is a panel nothing can prove.
 * `contracts/script/prove-tax-row.mjs` renders THIS, per venue, and reads the claims back out.
 *
 * WHY THE V3 CASE IS HERE AT ALL, having been absent for two rounds: it used to render under
 * `token.gradV2 &&`, so an aggregator was told a V3LP launch withholds on buys and a human was
 * not. The v3 failure is quieter than the v2 one and therefore worse to leave unsaid - v2
 * REVERTS and makes the trader look, v3 succeeds and pays short.
 */
export function FeeOnTransferPanel({ t, v2Dex }: { t: TokenSummary; v2Dex: string }) {
  // The venue, derived exactly as `tokenInfo.ts` derives `feeOnTransferLegs`. A curve that has
  // not migrated has `pair == address(0)`: the launchpad charges both legs of the curve itself
  // and an ordinary transfer is untaxed, so there is no fee-on-transfer claim to make.
  const onCurve = t.mode === "CURVE" && !t.graduated;
  if (onCurve) return null;
  const v2 = t.gradV2 === true;

  /** The live rate did not come back from the token. Every sentence here that prints a rate
   *  has to stop printing a number instead of printing the 0 sentinel. See lib/unread.ts. */
  const taxUnread = isUnread(t, UNREAD_ANTISNIPE);
  const base = `${t.taxBps / 100}%`;
  // THE BASE IS THE FLOOR, the same `Math.max` SafetyPanel's Tax row takes and for the same
  // reason: `currentTaxBps` of 0 means "not read", `read.ts` only ever publishes it alongside
  // the named read, and the one thing this panel must never do is print "charges its 0% tax"
  // under a heading that says it charges one. `taxUnread` covers the named case in words; the
  // floor covers the sentinel structurally, so neither depends on the other being right.
  const live = Math.max(t.taxBps, t.currentTaxBps || 0);
  // The rate FIGURE, dropped straight into "taxed {rate}" - so it must not carry the word
  // "tax" itself or the sentence reads "taxed 12% tax". Unread prints the floor the contract
  // guarantees, never the price, and says plainly that it is a floor.
  const rate = taxUnread ? `an unread rate (at least ${base})` : `${live / 100}%`;
  const rateAlone = taxUnread ? "rate" : `${live / 100}%`;

  return (
    <div className="glass border-warn/40 p-4">
      <div className="mb-1.5 flex items-center gap-2">
        <Flame size={14} className="text-warn" />
        <h3 className="font-display text-sm font-bold text-warn">{v2 ? "Fee-on-transfer token" : "Fee-on-transfer buys"}</h3>
      </div>

      {v2 ? (
        /* A graduated v2 launch is fee-on-transfer on BOTH sides, which is not a detail a
           holder can be left to discover from a failed transaction. The sell case is the
           sharp one: the tax is levied on the leg INTO the pair, so a plain
           swapExactTokensForTokens quotes off the gross, gets paid the net and is rejected
           by the pair's K check. Every route that does not use the fee-on-transfer entry
           point reverts, and most aggregators pick the plain one by default.

           "on EVERY transfer" is a load-bearing word and it was WRONG until R4-2. The
           token's constructor marked its treasury tax-exempt and the launchpad passes the
           CREATOR as the treasury, so the one seller this paragraph mattered to was the one
           seller it did not cover. Measured on a BNB Chain fork at 6%, two identical
           1,000,000-token sells through PancakeSwap's own router: the creator credited the
           pair the full 1,000,000 and took 39,701,986,343,113,720 wei out, a stranger
           credited 940,000 and took 37,330,983,018,861,821 - and the holders' vault was paid
           nothing at all by the creator's exit. The exemption is gone (LaunchToken's
           constructor says why), and the last sentence below is now a fact about the
           contract rather than a hope: contracts/test/BscGraduation.t.sol runs both sells
           from the same chain state and asserts the two levies equal. */
        <p className="text-[11px] leading-relaxed text-mut">
          {v2Dex} pair, taxed {rate} on every buy and sell. A plain swap can <b>revert</b> - use a fee-on-transfer swap, or set slippage above the rate.
        </p>
      ) : (
        /* THE V3 CASE, and the reason it needs its own paragraphs rather than the v2 ones.
           `LaunchToken._update` levies `from == pair` on every venue and gates `to == pair` on
           `v2Venue`, so on v3 the BUY leg is withheld and the sell leg is not - it cannot be,
           because a v3 pool checks `balanceBefore + amountIn <= balanceAfter` on its INPUT and
           would revert every sell (measured as exactly that in
           TransferTaxVenue.t.sol: a stranger's direct sell reverts `IIA` the moment the gate
           is dropped).

           And the output side is checked by NOBODY. The pool computes the gross, transfers it,
           and never looks again; the token takes the levy out of that same transfer. So the
           number a router returns - and the number it compares `amountOutMinimum` against - is
           the pool's gross, not what landed. Measured through Uniswap's own SwapRouter02 on
           BNB Chain with `amountOutMinimum` set to the router's OWN quote, i.e. a
           zero-tolerance guard:

               guard      90636197733520736950677160   cleared = true, tx SUCCESS
               recipient  88823473778850322211663617
               short by    1812723954670414739013543 = exactly 200 bps

           That is the sentence below: a successful swap is not evidence of a full fill. The
           wei are kept in the source rather than on the screen because the RULE is what a
           reader needs and the rate is their own token's, not this fixture's. */
        <p className="text-[11px] leading-relaxed text-mut">
          Buys are taxed {rate}. A swap can succeed while you receive {rateAlone} less, so set slippage above the rate and check your balance.
        </p>
      )}
    </div>
  );
}
