// INK Launcher's Portfolio: the pure part. The app's wallet read (lib/server/actions.ts WalletInfo, served by /api/wallet)
// and the other tokens of Ink that the wallet holds (./held.ts) -> the rows the page prints. A value that did not read is null
// and prints as "-", never 0. Tested in scripts/inkpad-site.test.mjs.
import type { Held } from "./held";
import type { MarketRow } from "./market";

export interface InkWallet {
  address: string;
  ethBalance: number | null;
  wethBalance: number | null;
  holdings: { address: string; symbol: string; name: string; balance: number; logo?: string; priceUsd?: number | null; external?: boolean }[];
  more?: number;
  /** "others": the tokens that were not launched here */
  unread?: ("native" | "base" | "holdings" | "others")[];
}

export interface InkHoldingRow { address: string; symbol: string; name: string; balance: number; logo?: string; valueUsd: number | null }

const fin = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** What the token feed says each token is worth (USD per token, by lower-case address) and what one ETH is worth; a
 *  price that did not read is left out. The wallet read itself carries no price for the pad's own tokens. */
export interface InkPrices { usd: Record<string, number>; ethUsd: number | null }
export function inkPrices(tokens: readonly { address: string; priceUsd: number; priceBase: number; quoteSymbol: string; unread?: string[] }[], quoteUnread: string): InkPrices {
  const usd: Record<string, number> = {};
  let ethUsd: number | null = null;
  for (const t of tokens) {
    if (!(t.priceUsd > 0) || !Number.isFinite(t.priceUsd) || (t.unread ?? []).includes(quoteUnread)) continue;
    usd[t.address.toLowerCase()] = t.priceUsd;
    if (ethUsd === null && t.priceBase > 0 && /^W?ETH$/.test(t.quoteSymbol)) ethUsd = t.priceUsd / t.priceBase;
  }
  return { usd, ethUsd };
}

/** The wallet read with the tokens from elsewhere added (null = not read yet). `know`: what the terminal's list, or a token's
 *  own page, says about one. */
export function withOthers(w: InkWallet, others: readonly Held[] | null, know: (address: string) => MarketRow | undefined): InkWallet {
  if (!others) return { ...w, unread: [...(w.unread ?? []), "others"] };
  const own = new Set((w.holdings ?? []).map((h) => h.address.toLowerCase())), rows = others.filter((h) => !own.has(h.address)).map((h) => ({ h, r: know(h.address) }));
  const worth = rows.filter(({ h, r }) => !r?.price || r.price * h.balance >= 0.01);
  return {
    ...w, more: (w.more ?? 0) + rows.length - worth.length,
    holdings: [...(w.holdings ?? []), ...worth.map(({ h, r }) => ({ address: h.address, symbol: r?.symbol ?? "", name: r?.name || r?.symbol || `${h.address.slice(0, 6)}…${h.address.slice(-4)}`, balance: h.balance, logo: r?.image ?? undefined, /* (a trap has a price that nobody is paid) */ priceUsd: r && r.back === undefined ? r.price : null, external: true }))],
  };
}

/** ETH as text (with what was paid out in its token form, when both read) and its value, the token rows largest value first, their
 *  total, and what did not read. `waits`: the part that is not in the wallet's own ETH yet. A value is null while any part of it is
 *  unknown (that part, one token's price): a sum with a hole in it is not a total. (A token from elsewhere that nobody gives a price
 *  for is no hole: there is nothing to sell it for.) */
export function inkPortfolioRows(w: InkWallet, prices: InkPrices = { usd: {}, ethUsd: null }): { eth: string; waits: number; ethUsd: number | null; tokensUsd: number | null; rows: InkHoldingRow[]; unreadHoldings: boolean; unreadOthers: boolean; more: number } {
  const unread = new Set(w.unread ?? []);
  const native = unread.has("native") || !fin(w.ethBalance) ? null : w.ethBalance;
  const wrapped = unread.has("base") || !fin(w.wethBalance) ? null : w.wethBalance;
  const ethNum = native === null ? null : native + (wrapped ?? 0);
  const eth = ethNum === null ? "-" : `${ethNum.toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH`;
  const valueOf = (h: { address: string; balance: number; priceUsd?: number | null }): number | null => {
    const p = fin(h.priceUsd) && h.priceUsd > 0 ? h.priceUsd : prices.usd[h.address.toLowerCase()];
    return fin(p) && p > 0 ? p * h.balance : null;
  };
  const rows = (w.holdings ?? [])
    .filter((h) => fin(h.balance) && h.balance > 0 && /^0x[0-9a-fA-F]{40}$/.test(h.address))
    .map((h) => ({ address: h.address, symbol: h.symbol, name: h.name, balance: h.balance, logo: h.logo, valueUsd: valueOf(h) }))
    .sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || b.balance - a.balance || a.address.localeCompare(b.address));
  const priceless = new Set((w.holdings ?? []).filter((h) => h.external).map((h) => h.address)), known = rows.every((r) => r.valueUsd !== null || priceless.has(r.address));
  const tokensUsd = unread.has("holdings") || unread.has("others") || !known ? null : rows.reduce((t, r) => t + (r.valueUsd ?? 0), 0);
  return { eth, waits: wrapped ?? 0, ethUsd: ethNum !== null && wrapped !== null && prices.ethUsd !== null ? ethNum * prices.ethUsd : null, tokensUsd, rows, unreadHoldings: unread.has("holdings"), unreadOthers: unread.has("others"), more: fin(w.more) && w.more > 0 ? w.more : 0 };
}
