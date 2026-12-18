// STARKPad stocks fast lane: what the trade box SHOWS, as pure data (tested in scripts/stock-fast.test.mjs). Every
// number comes from the quote or from lib/starknet/stockFast.ts constants; nothing here is hard-coded prose about
// time or fees. Unknown values are "-". Brand: STARKPad only.
import { FAST, etaText, fastEta, refundWithinS, SELL_NOTE, type FastQuote, type FastStock } from "@/lib/starknet/stockFast";

export const DASH = "-";
/** A raw integer as a plain decimal, trimmed to `max` fraction digits (rounded DOWN: never shows more than there is). */
export function amt(raw: string | bigint | null | undefined, decimals: number, max = 6): string {
  if (raw === null || raw === undefined) return DASH;
  let v: bigint;
  try { v = BigInt(raw); } catch { return DASH; }
  if (v < 0n) return DASH;
  const base = 10n ** BigInt(decimals), whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").slice(0, max).replace(/0+$/, "");
  return `${whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? "." + frac : ""}`;
}
export const usd = (raw6: string | bigint | null | undefined) => (amt(raw6, 6, 2) === DASH ? DASH : `$${amt(raw6, 6, 2)}`);
export const pct = (bps: number | null | undefined) => (typeof bps === "number" && Number.isFinite(bps) ? `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%` : DASH);
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 8)}...${a.slice(-4)}` : a);
const clock = (unixS: number) => { const d = new Date(unixS * 1000); return Number.isFinite(d.getTime()) ? d.toISOString().slice(11, 19) + " UTC" : DASH; };

export interface Line { label: string; value: string; note?: string }
/** The quote lines: price, STARKPad fee with its dollar amount, network cost, what you get, the signed minimum, time. */
export function quoteLines(q: FastQuote | null, stock: Pick<FastStock, "symbol" | "decimals">, feeBps: number | null): Line[] {
  if (!q) return [
    { label: "Price", value: DASH }, { label: "STARKPad fee", value: DASH }, { label: "Network cost", value: DASH },
    { label: "You get about", value: DASH }, { label: "Minimum you get", value: DASH }, { label: "Time", value: DASH },
  ];
  const buy = q.side === "buy";
  let price = DASH;
  try {
    const tokens = buy ? BigInt(q.expected) : BigInt(q.order.amountIn), dollars = buy ? BigInt(q.order.amountIn) - BigInt(q.fee6) - BigInt(q.solverCost6) : BigInt(q.gross6 ?? "0") + BigInt(q.solverCost6);
    if (tokens > 0n && dollars > 0n) price = `${usd((dollars * 10n ** BigInt(stock.decimals)) / tokens)} per ${stock.symbol}`;
  } catch { price = DASH; }
  const usd6 = buy ? q.order.amountIn : q.gross6 ?? null;
  let eta = DASH;
  try { if (usd6 !== null) eta = etaText(fastEta(q.side, BigInt(usd6))); } catch { eta = DASH; }
  return [
    { label: "Price", value: price },
    { label: "STARKPad fee", value: `${pct(feeBps)} (${usd(q.fee6)})` },
    { label: "Network cost", value: usd(q.solverCost6), note: "Covers the fast lane's transactions on both chains." },
    { label: "You get about", value: buy ? `${amt(q.expected, stock.decimals)} ${stock.symbol}` : `${amt(q.expected, 6, 2)} USDC` },
    { label: "Minimum you get", value: buy ? `${amt(q.order.minOut, stock.decimals)} ${stock.symbol}` : `${amt(q.order.minOut, 6, 2)} USDC`, note: buy ? undefined : SELL_NOTE },
    { label: "Time", value: eta, note: `If it can't be filled, your ${buy ? "USDC" : stock.symbol} comes back automatically within about ${refundWithinS(q.side)} seconds.` },
  ];
}
/** Exactly what the wallet signs, call by call, in plain words (no blind signing). */
export function signLines(q: FastQuote, stock: Pick<FastStock, "symbol" | "decimals">): string[] {
  const buy = q.side === "buy";
  const pay = buy ? `${amt(q.order.amountIn, 6)} USDC` : `${amt(q.order.amountIn, stock.decimals, 18)} ${stock.symbol}`;
  const min = buy ? `${amt(q.order.minOut, stock.decimals, 18)} ${stock.symbol}` : `${amt(q.order.minOut, 6)} USDC`;
  return [
    `1. Allow STARKPad's stock escrow (${short(q.escrow)}) to take exactly ${pay} from your wallet, and nothing more.`,
    `2. Place a ${buy ? "buy" : "sell"} order in that escrow: you pay ${pay} and receive at least ${min}, STARKPad fee at most ${pct(q.order.maxFeeBps)}, valid until ${clock(q.order.deadline)}. Only STARKPad's solver (${short(q.order.solver)}) can fill it; after that time anyone can send it back to you.`,
  ];
}
/** The one-line promise above the box, from the constants. */
export const fastHeadline = (side: "buy" | "sell", usd6: bigint | null) => {
  const e = fastEta(side, usd6 ?? FAST.minOrder6);
  return side === "buy" ? `Fast lane: your ${"stock"} arrives in ${etaText(e)}.` : `Fast lane: you are paid in ${etaText(e)}.`;
};
export const limitsText = () => `Fast lane orders: $${Number(FAST.minOrder6 / 1_000_000n)} to $${Number(FAST.orderCap6 / 1_000_000n)}, during regular US market hours.`;
