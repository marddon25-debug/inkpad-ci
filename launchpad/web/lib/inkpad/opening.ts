// What speaks against opening a token the way the form has it, before it is launched: name, price and tax cannot be changed afterwards.
// Pure. Tested in scripts/inkpad-receivers.test.mjs.

/** So much of a coin is a market cap that nobody means when no dollar price stands beside it: about a quarter of a million dollars. (The
 *  field asks for the coin then: "5000" is 5,000 ETH, the token opens at $7.6 million, and nobody ever buys it.) */
const FAR: Readonly<Record<string, number>> = { ETH: 100, WETH: 100, kBTC: 3 };
const few = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 6 });

/** A share of the supply, in percent, as the form says it: an estimate, and never "0.00%" for something. */
export const inkShareWords = (pct: number): string => (pct > 0 && pct < 0.01 ? "Less than 0.01%" : `About ${pct.toFixed(pct < 10 ? 2 : 1)}%`);
/** In words, or "": nothing. The same words come out for the same numbers: they are what the second press agrees to. */
export function inkOpeningDoubt(o: { cap: number; symbol: string; /** dollars for one of the coin, 0 = not known */ usd: number; /** the opening buy, in the coin */ buy: number; /** what it gets of the supply, in percent; null = not known */ share: number | null }): string {
  const all: string[] = [];
  if (!(o.usd > 0) && o.cap > (FAR[o.symbol] ?? Infinity)) all.push(`This opens at a market cap of ${few(o.cap)} ${o.symbol}. No dollar price could be read: the field is in ${o.symbol}, not in dollars.`);
  // (a buy of real money, not one that is small itself)
  if (o.share !== null && o.share < 0.01 && (o.usd > 0 ? o.buy * o.usd >= 20 : o.buy >= 0.01)) all.push(`The opening buy of ${few(o.buy)} ${o.symbol} gets ${o.share < 0.0001 ? "next to nothing" : `about ${Number(o.share.toPrecision(1))}%`} of the supply: the market cap is far too high for it.`);
  return all.join(" ");
}
