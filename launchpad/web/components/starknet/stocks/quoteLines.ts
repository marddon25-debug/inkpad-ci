// The S- quote as the trade box prints it: every fee of launchpad/docs/STOCK_ROUTE_B_DESIGN.md §10 on its own line,
// "Minimum you get" (the floor the signed order guarantees: the box cannot pay less), the expected amount and the
// expected time (~22 s buy, ~25 s sell, §9). Amounts are bigint all the way (JS numbers overshoot 18-dp balances) and
// rounded DOWN for display. Unknown = "-". Pure: tested in scripts/starknet-stocks-b-ui.test.mjs.
import { DASH, fmtBps, fmtUsd, fmtWei } from "@/lib/format";
import type { ConfirmAnswer, StockQuote } from "@/lib/client/stocksApi";
import { BUY_EXTRA_FEE_BPS, buyFromWire, buyMinOut, floorDropped, orderFeeUsdg, sellFromWire, type BuyOrder, type SellOrder, type Wire } from "@/lib/starknet/stockRouteB";
import { etaSeconds } from "./timeline";

export type FeeKey = "layerswap" | "dex" | "kyber" | "platform" | "keeper" | "gas" | "igp" | "hook";
export interface FeeLine { key: FeeKey; label: string; value: string; hint?: string }
export interface QuoteView {
  side: "buy" | "sell"; pay: string; expected: string; minimum: string; rate: string; eta: string; etaS: number;
  lines: FeeLine[]; ifNotFilled: string;
}

/** Owner 2026-12-14: no route or path details on the page (no chains, bridges or venues): one STARKPad fee line and
 *  the network fee. Every other cost is inside "All-in price". */
export const BUY_FEE_KEYS: readonly FeeKey[] = ["platform", "gas"];
export const SELL_FEE_KEYS: readonly FeeKey[] = ["platform", "gas"];

const USDC_DP = 6;
const big = (v: unknown): bigint | null => {
  const s = String(v ?? "");
  return /^\d{1,60}$/.test(s) ? BigInt(s) : null;
};
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const amt = (raw: bigint | null, dp: number, sym: string) => (raw === null ? DASH : fmtWei(raw, dp, sym));
const usd6 = (raw: bigint | null) => (raw === null ? DASH : fmtUsd(Number(raw) / 1e6));

/** "STARKPad fee": the rate and its dollar amount, "0.5% ($0.25)". The rate is the order's signed feeBps (the most it
 *  pays: the box charges the route's current fee when that is lower); the dollars are that rate at the order's floor
 *  fill (costs.feeUsdg, USDG 6 dp). An unknown rate = "-"; an unknown amount leaves the rate alone. */
export const PLATFORM_FEE_LABEL = "STARKPad fee";
export const PLATFORM_FEE_HINT = "STARKPad's fee, taken from the dollars traded. Every other cost is already in the all-in price.";
/** A buy adds STARKPad's Starknet fee (costs.extraFee6, BUY_EXTRA_FEE_BPS) to the route's own: one line, "3% ($0.15)". */
export function platformFee(costs: { feeBps?: unknown; feeUsdg?: unknown; extraFee6?: unknown } | null | undefined, fallbackBps?: unknown): string {
  const bps0 = num(costs?.feeBps ?? fallbackBps);
  if (bps0 === null || bps0 < 0) return DASH;
  const extra = big(costs?.extraFee6);
  const bps = bps0 + (extra !== null && extra > 0n ? BUY_EXTRA_FEE_BPS : 0);
  const usd = big(costs?.feeUsdg);
  return usd === null ? fmtBps(bps) : `${fmtBps(bps)} (${usd6(usd + (extra ?? 0n))})`;
}
/** The fee of the ORDER being signed, from its own fields (never the server's summary): feeBps and its dollars. */
export function orderFeeCosts(side: "buy" | "sell", o: BuyOrder | SellOrder): { feeBps: number; feeUsdg?: string } {
  const v = orderFeeUsdg(side, o as { feeBps: number; keeperFee: bigint; minIn?: bigint; minOut?: bigint });
  return { feeBps: o.feeBps, ...(v === null ? {} : { feeUsdg: v.toString() }) };
}

export const fmtEta = (s: number) => (Number.isFinite(s) && s > 0 ? (s < 60 ? `~${Math.round(s)} s` : `~${Math.ceil(s / 60)} min`) : DASH);

/** The quote's lines. `decimals`: the S- token's (18 for stocks, 6 for S-USDG) when the quote doesn't say. */
export function quoteView(q: StockQuote, decimals = 18): QuoteView {
  const dp = Number.isInteger(q.decimals) ? (q.decimals as number) : decimals;
  const sym = q.symbol || DASH;
  const buy = q.side === "buy";
  const pay = big(q.pay), expect = big(q.expect), min = big(q.min);
  const inDp = buy ? USDC_DP : dp, outDp = buy ? dp : USDC_DP;
  const inSym = buy ? "USDC" : sym, outSym = buy ? sym : "USDC";
  // the all-in price of one S- token in USDC (6 dp), from what you pay and what you're expected to get
  const usdcPerS = pay && expect && pay > 0n && expect > 0n
    ? (buy ? (pay * 10n ** BigInt(dp)) / expect : (expect * 10n ** BigInt(dp)) / pay)
    : null;
  const waitS = buy ? 0 : num((q as { waitS?: unknown }).waitS) ?? 0;
  const etaS = etaSeconds(q.side, waitS);

  const lines: FeeLine[] = [
    { key: "platform", label: PLATFORM_FEE_LABEL, value: platformFee(q.costs, q.feeBps), hint: PLATFORM_FEE_HINT },
    { key: "gas", label: "Starknet network fee", value: "Shown in your wallet", hint: "Your wallet shows the exact fee before you sign (usually cents)." },
  ];
  return {
    side: q.side,
    pay: amt(pay, inDp, inSym),
    expected: expect === null ? DASH : `≈ ${fmtWei(expect, outDp, outSym)}`,
    minimum: amt(min, outDp, outSym),
    rate: usdcPerS === null ? DASH : `1 ${sym} ≈ ${fmtWei(usdcPerS, USDC_DP, "USDC")}`,
    eta: fmtEta(etaS), etaS,
    lines,
    ifNotFilled: buy ? "Your dollars come back to this wallet (USDC or S-USDG), less the STARKPad fee." : "Your S- tokens come back to this wallet, free.",
  };
}

/** The minimum as raw units (what the signed order guarantees), or null when the quote has none. */
export const quoteMinimum = (q: StockQuote): bigint | null => big(q.min);

/** Audit M3: the order about to be signed against the quote on screen. The preview is up to 15 s old and the order is
 *  built from new quotes on the click, so its floor can be under "Minimum you get". `moved` = it is lower than shown by
 *  more than 10 bps (or can't be read): the wallet must not open; `quote` = the same quote with the order's own
 *  numbers, to show before asking again.
 *  Buy: the floor is the ORDER's (floor rate on its guaranteed arrival). Sell: what the order sends Layerswap (lsAmount,
 *  signed) and the USDC minimum Layerswap quoted for it. */
export function signedFloor(shown: StockQuote, answer: Pick<ConfirmAnswer, "side" | "order" | "quote">): { moved: boolean; quote: StockQuote } {
  const ansMin = big(answer.quote?.min), ansExpect = big(answer.quote?.expect);
  try {
    if (shown.side === "buy" && answer.side === "buy") {
      const ob = buyFromWire(answer.order as Wire<BuyOrder>);
      const signed = buyMinOut(ob);
      // the fee line is the ORDER's: its signed feeBps and that rate's dollars at its floor fill
      const fee = orderFeeCosts("buy", ob);
      return { moved: floorDropped(big(shown.min), signed), quote: { ...shown, feeBps: fee.feeBps, costs: { ...shown.costs, feeUsdg: undefined, ...fee }, min: (signed ?? 0n).toString(), expect: (ansExpect ?? big(shown.expect) ?? 0n).toString() } };
    }
    if (shown.side === "sell" && answer.side === "sell") {
      const o = sellFromWire(answer.order as Wire<SellOrder>);
      const moved = floorDropped(big(shown.min), ansMin) || floorDropped(big(shown.lsAmount), o.lsAmount);
      const fee = orderFeeCosts("sell", o);
      return { moved, quote: { ...shown, feeBps: fee.feeBps, costs: { ...shown.costs, feeUsdg: undefined, ...fee }, min: (ansMin ?? 0n).toString(), expect: (ansExpect ?? big(shown.expect) ?? 0n).toString(), lsAmount: o.lsAmount.toString(), minOut: o.minOut.toString() } };
    }
  } catch { /* an unreadable order is never signed */ }
  return { moved: true, quote: shown };
}
