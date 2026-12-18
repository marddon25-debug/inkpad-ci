// INK Launcher's Portfolio: the pure part. The app's wallet read (lib/server/actions.ts WalletInfo, served by /api/wallet)
// -> the rows the page prints. A value that did not read is null and prints as "-", never 0. Tested in
// scripts/inkpad-site.test.mjs.

export interface InkWallet {
  address: string;
  ethBalance: number | null;
  wethBalance: number | null;
  holdings: { address: string; symbol: string; name: string; balance: number; logo?: string; priceUsd?: number | null; external?: boolean }[];
  more?: number;
  unread?: ("native" | "base" | "holdings")[];
}

export interface InkHoldingRow { address: string; symbol: string; name: string; balance: number; logo?: string; valueUsd: number | null }

const fin = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** ETH as text (native + wrapped, when both read), the token rows largest value first, and what did not read. */
export function inkPortfolioRows(w: InkWallet): { eth: string; rows: InkHoldingRow[]; unreadHoldings: boolean; more: number } {
  const unread = new Set(w.unread ?? []);
  const native = unread.has("native") || !fin(w.ethBalance) ? null : w.ethBalance;
  const wrapped = unread.has("base") || !fin(w.wethBalance) ? null : w.wethBalance;
  const ethNum = native === null ? null : native + (wrapped ?? 0);
  const eth = ethNum === null ? "-" : `${ethNum.toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH${wrapped !== null && wrapped > 0 ? " (incl. WETH)" : ""}`;
  const rows = (w.holdings ?? [])
    .filter((h) => fin(h.balance) && h.balance > 0 && /^0x[0-9a-fA-F]{40}$/.test(h.address))
    .map((h) => ({ address: h.address, symbol: h.symbol, name: h.name, balance: h.balance, logo: h.logo, valueUsd: fin(h.priceUsd) && h.priceUsd > 0 ? h.priceUsd * h.balance : null }))
    .sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || b.balance - a.balance || a.address.localeCompare(b.address));
  return { eth, rows, unreadHoldings: unread.has("holdings"), more: fin(w.more) && w.more > 0 ? w.more : 0 };
}
