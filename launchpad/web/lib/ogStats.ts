import { fmtUsd, fmtUsdCompact } from "./format";
import { usdState } from "./usd";
import type { WithUnread } from "./unread";

/**
 * THE THREE NUMBERS ON THE SOCIAL CARD, DECIDED WHERE THEY CAN BE MEASURED.
 *
 * `app/token/[address]/opengraph-image.tsx` renders a PNG. That makes it the one surface in
 * this app where the usual answer - print what was read, name the missing half in a `title`
 * - is not available: an unfurl in a Telegram group has no hover, and the image outlives the
 * request that produced it. It is also the surface most likely to be the ONLY thing a reader
 * ever sees of a launch.
 *
 * It published `PRICE $0.000029  MARKET CAP $29.0K` while the token page, in the same second
 * off the same reads, correctly refused to print a dollar sign at all: both figures are
 * `<quote units> * <the quote asset's USD price>` and the second half was `lib/server/
 * prices.ts`' fixed anchor - "a ROUND ORDER OF MAGNITUDE on purpose, not a quote". 29.0K is
 * 45.872 * 600, baked into a raster.
 *
 * So the dollar figure is not softened here, it is REPLACED by the reading it was derived
 * from. "MARKET CAP 45.872 WBNB" is a complete, true sentence that needs no caveat. Same five
 * states as every other surface (lib/usd.ts); only the rendering differs, because satori
 * cannot draw the subscript digits `fmtPrice` uses and the label has to carry its own unit.
 *
 * Extracted from the route so it can be asserted: `contracts/script/prove-tax-row.mjs` runs
 * all four states through it. A metadata route's default export cannot be called from a test
 * without rendering a PNG, and "the one surface with no caveats" is the last place to accept
 * an unproven branch.
 */

export type OgToken = WithUnread & {
  priceUsd: number;
  priceBase: number;
  mcapUsd: number;
  mcapBase: number;
  quoteSymbol: string;
};

/**
 * A USD amount with no subscript digits. `fmtUsd` renders tiny prices as `$0.0₈187`, and
 * U+2080..U+2089 are not in satori's bundled font - they come out as tofu boxes on the card.
 * Plain decimals instead, trailing zeros trimmed.
 */
export function plainUsd(n: number): string {
  if (!n || !isFinite(n) || n <= 0) return "$0";
  if (n >= 0.01) return fmtUsd(n);
  const decimals = Math.min(18, Math.max(2, -Math.floor(Math.log10(n)) + 2));
  return `$${n.toFixed(decimals).replace(/0+$/, "").replace(/\.$/, "")}`;
}

/** The same figure in the quote asset's own units, under the same no-subscript rule. The
 *  unit is part of the string because the card's label ("MARKET CAP") cannot carry it. */
export function plainQuote(n: number, symbol: string): string {
  const unit = symbol ? ` ${symbol}` : "";
  if (!n || !isFinite(n) || n <= 0) return `0${unit}`;
  if (n >= 0.001) return `${n.toLocaleString("en-US", { maximumSignificantDigits: 6 })}${unit}`;
  const decimals = Math.min(18, Math.max(3, -Math.floor(Math.log10(n)) + 2));
  return `${n.toFixed(decimals).replace(/0+$/, "").replace(/\.$/, "")}${unit}`;
}

/** The card's stat row: label + value, in order, with nothing unstatable in it. */
export function ogStats(t: OgToken | null | undefined): { k: string; v: string }[] {
  if (!t) return [];
  const unit = t.quoteSymbol || "";
  const price =
    usdState({ data: t, usd: t.priceUsd, base: t.priceBase, quoteSymbol: unit }) === "quote-units"
      ? plainQuote(t.priceBase, unit)
      : t.priceUsd > 0
        ? plainUsd(t.priceUsd)
        : "";
  const mcap =
    usdState({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: unit }) === "quote-units"
      ? plainQuote(t.mcapBase, unit)
      : t.mcapUsd > 0
        ? t.mcapUsd >= 1
          ? fmtUsdCompact(t.mcapUsd)
          : plainUsd(t.mcapUsd)
        : "";
  return [
    ...(price ? [{ k: "PRICE", v: price }] : []),
    ...(mcap ? [{ k: "MARKET CAP", v: mcap }] : []),
    // Fixed by the contract, read from nothing, true of every launch this pad has made.
    { k: "SUPPLY", v: "1B fixed" },
  ];
}
