import { isUnread, UNREAD_QUOTE_USD, type WithUnread } from "./unread";
import { fmtBase, fmtPrice, fmtUsd, fmtUsdCompact } from "./format";

/**
 * THE ONE DECISION EVERY DOLLAR FIGURE ON THIS SITE MAKES.
 *
 * Every USD magnitude the app prints is `<figure in quote units> * <the quote asset's USD
 * price>`. That is TWO reads, and either half can be missing in a way a number cannot
 * express. `components/ui.tsx`'s `UsdStat` worked the four cases out for the token page's
 * header and got them right; nine other surfaces then printed the same product with a `$`
 * in front of it and no branch at all. Measured on one fork, in one second, with CoinGecko
 * refused at the resolver:
 *
 *     token page      MARKET CAP 45.872 WBNB     <- correctly refuses to print a $
 *     board header    $73.4K MARKET CAP
 *     board card      $27.5K
 *     board card      $600.00                    <- ./server/prices' ANCHOR CONSTANT,
 *                                                   rendered as a market cap
 *     OG share card   MARKET CAP $29.0K          <- baked into a PNG
 *
 * So the decision lives here, once, and `UsdStat` is one of its callers rather than its
 * owner. A second copy of a four-state rule is a rule with a half-life.
 *
 * THE STATES, and why a dash is wrong for two of them:
 *
 *   pending      the payload has not arrived. "…", not 0.
 *   unread       the FIGURE's own source did not answer (the pool balances, the trade
 *                sweep). A dash, and the reason in the title. Never 0: "$0 liquidity"
 *                beside a live chart is the loudest rug signal a page can emit.
 *   quote-units  the USD REFERENCE is the one that is missing or unfounded. The figure
 *                itself WAS read, so it is printed in the unit it was read in
 *                ("45.872 WBNB"). Dashing it out here throws away a good reading; printing
 *                it with a `$` publishes a constant as a measurement.
 *   no-unit      the same, with no single quote asset to fall back to (a total summed
 *                across chains, or a portfolio spanning WETH and USDC pairs). There is
 *                nothing honest left to print, so this one IS a dash.
 *   usd          both halves answered. Dollars.
 *
 * `rate` is optional and the branch differs by design. When a caller HAS the rate
 * (`MarketData.quoteUsd`) the test is on the rate, never on the product, because `usd == 0`
 * is also what a genuinely empty pool produces against a perfectly good reference and "$0"
 * is the right answer to that one. When a caller does not carry the rate, `base > 0` with
 * no USD figure is the same fact by arithmetic: the only way to multiply a positive figure
 * into nothing is a zero rate.
 *
 * Client-safe on purpose - `lib/unread.ts` says why the vocabulary lives outside
 * `lib/server`: the surfaces that must not print a default are client components.
 */

export type UsdState = "pending" | "unread" | "quote-units" | "no-unit" | "usd";

export interface UsdInput {
  /** The payload carrying `unread`. `null`/`undefined` = it has not arrived yet. */
  data: WithUnread | null | undefined;
  /** The figure in dollars, i.e. the product. */
  usd: number;
  /** The same figure in the quote asset's own units - what was actually read. */
  base: number;
  /** The unit to label `base` with. Empty = no single unit (a mixed-asset total). */
  quoteSymbol?: string;
  /** The FIGURE's own source, when it has one that can be absent. A market cap read off
   *  the launch record has none: a page rendering at all has that. */
  source?: string;
  /** The USD rate itself, when the caller has it. See the note above on why it wins. */
  rate?: number;
}

export interface UsdReading {
  state: UsdState;
  /** What to print. */
  text: string;
  /** Why, for a `title` attribute. Empty when there is nothing to explain. */
  title: string;
}

/** Which of the five cases this figure is in. The whole doctrine, with no formatting. */
export function usdState(i: UsdInput): UsdState {
  if (i.data === null || i.data === undefined) return "pending";
  if (i.source && isUnread(i.data, i.source)) return "unread";
  const noUnit = !i.quoteSymbol;
  if (isUnread(i.data, UNREAD_QUOTE_USD)) return noUnit ? "no-unit" : "quote-units";
  // No reference for this quote asset AT ALL is not a failure and is never flagged - but it
  // must not print "$0" either. See lib/unread.ts on UNREAD_QUOTE_USD.
  const noRate = typeof i.rate === "number" ? !(i.rate > 0) : i.base > 0 && !(i.usd > 0);
  if (noRate) return noUnit ? "no-unit" : "quote-units";
  return "usd";
}

/** True when the missing half is the USD reference rather than an absent market for it. */
const refused = (i: UsdInput) => isUnread(i.data, UNREAD_QUOTE_USD);

export interface UsdOptions extends UsdInput {
  /** "magnitude" = a market cap / liquidity / volume ($45.6K). "price" = a unit price. */
  kind?: "magnitude" | "price";
  /** What "the payload has not arrived" prints. */
  pendingText?: string;
  /** What a founded, genuinely-zero figure prints. Defaults to the formatter's own "$0". */
  emptyText?: string;
}

/** The doctrine plus the app's formatters: text to print, and the reason to hover. */
export function readUsd(i: UsdOptions): UsdReading {
  const state = usdState(i);
  const sym = i.quoteSymbol ?? "";
  const price = i.kind === "price";
  const inQuote = price ? `${fmtPrice(i.base)}${sym ? ` ${sym}` : ""}` : fmtBase(i.base, sym);
  switch (state) {
    case "pending":
      return { state, text: i.pendingText ?? "…", title: "" };
    case "unread":
      return { state, text: "-", title: `Not read: ${i.source}. This is not a measurement of zero.` };
    case "quote-units":
      return {
        state,
        text: inQuote,
        title: refused(i)
          ? `Not read: ${UNREAD_QUOTE_USD}. Shown in ${sym}, which is what was read.`
          : `No USD reference for ${sym}, so this is shown in ${sym} - the figure that was read.`,
      };
    case "no-unit":
      return {
        state,
        text: "-",
        title: refused(i)
          ? `Not read: ${UNREAD_QUOTE_USD}. These figures span more than one quote asset, so there is no unit to fall back to.`
          : "No USD reference for these quote assets, and more than one of them, so there is no unit to fall back to.",
      };
    default:
      if (!(i.usd > 0) && i.emptyText !== undefined) return { state, text: i.emptyText, title: "" };
      return { state, text: price ? fmtUsd(i.usd) : fmtUsdCompact(i.usd), title: "" };
  }
}

/**
 * THE SAME DECISION FOR A SIGNED FIGURE - realised PnL, and nothing else so far.
 *
 * A magnitude cannot be negative; a PnL can, and the app's formatters answer "$0" to every
 * negative input (`fmtUsdCompact` bails on `n <= 0`). So three surfaces each grew their own
 * four-line `fmtSignedUsd` that took `Math.abs` and prefixed the sign - and all three then
 * called it on `<quote figure> * <the quote asset's USD price>` with no test on the second
 * half, which is the defect this module exists to end. Three copies of a rule is a rule with
 * a half-life, so the sign lives here too and the states stay exactly the five above.
 *
 * The MAGNITUDE goes through `readUsd`, so a refused reference falls back to quote units
 * ("-5.2 WBNB") rather than to a dash or to an anchored dollar figure, and the sign is put
 * back on the front where a reader expects it. `usd`/`base` are passed signed; this takes
 * their absolute values itself, because "which sign" and "which unit" are separate questions
 * and only the second one is in doubt.
 */
export function readSignedUsd(i: UsdOptions): UsdReading {
  const r = readUsd({ ...i, usd: Math.abs(i.usd), base: Math.abs(i.base) });
  // The sign is only ever printed on a figure that IS one. "-" and "…" are not numbers, and
  // a genuine zero has no sign to state.
  if (r.state === "unread" || r.state === "no-unit" || r.state === "pending") return r;
  const n = i.usd || i.base;
  if (!(Number.isFinite(n) && n !== 0)) return r;
  return { ...r, text: `${n > 0 ? "+" : "-"}${r.text}` };
}

/**
 * The same decision for a TOTAL over many rows, which is where it is easiest to lose.
 *
 * A sum is unfounded the moment ANY row in it is, because the rows are added together: one
 * launch priced off the anchor moves the board header's "market cap" and nothing on screen
 * says which one. The unit survives only if every row shares it.
 */
export function totalUsd<T extends WithUnread & { quoteSymbol?: string }>(
  rows: readonly T[],
  usd: (r: T) => number,
  base: (r: T) => number,
): UsdInput {
  const syms = new Set(rows.map((r) => r.quoteSymbol ?? "").filter(Boolean));
  return {
    data: { unread: rows.some((r) => isUnread(r, UNREAD_QUOTE_USD)) ? [UNREAD_QUOTE_USD] : [] },
    usd: rows.reduce((s, r) => s + (Number(usd(r)) || 0), 0),
    base: rows.reduce((s, r) => s + (Number(base(r)) || 0), 0),
    quoteSymbol: syms.size === 1 ? [...syms][0] : "",
  };
}

/**
 * `totalUsd` plus the one thing every caller of it also has to get right: A FEED THAT HAS NOT
 * ARRIVED IS NOT AN EMPTY FEED.
 *
 * `null` rows means the payload is still in flight, and summing nothing gives 0 - which is
 * the same "$0" a chain with no launches on it honestly has. Both hero stats on the site (`/`
 * and `/chain/<key>`) hand-rolled the guard next to a hand-rolled `reduce` and a raw
 * `fmtUsdCompact`, and both printed `$69.4K` off ./server/prices' anchor while `/board`'s
 * header and `/chains` - the same sum, over the same launches, in the same second - printed
 * `115.601 WBNB`. Two pages, two copies, one wrong answer each; so the combination lives here
 * once and both pages are callers.
 */
export function readTotalUsd<T extends WithUnread & { quoteSymbol?: string }>(
  rows: readonly T[] | null | undefined,
  usd: (r: T) => number,
  base: (r: T) => number,
  opts: { pendingText?: string } = {},
): UsdReading {
  const t = totalUsd(rows ?? [], usd, base);
  return readUsd({ ...t, data: rows ? t.data : null, pendingText: opts.pendingText });
}
