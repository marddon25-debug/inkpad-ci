// What a bundle wallet put into a token and got out of it, from the site's list of trades (the Bundler's profit figures).
//
// The list has what the wallet itself paid and got, the site's fee and the creator's tax taken off (lib/inkpad/padBook.ts
// digest). Only the bundle's own 1% is not in it, because it goes past the trade (a step of the same order on a pool, a payment of
// its own on a curve): a buy trades 99% of what is spent, and 1% of what a sale returns goes on.
// Pure: tested in scripts/inkpad-launchfix.test.mjs.

/** The bundle's fee on Ink, in hundredths of a percent. */
export const INK_BUNDLE_BPS = 100;

/** One row of the list as the wallet saw it: ETH spent or received, tokens received or given. */
export function inkRow(x: { side: string; baseAmount: number; tokenAmount: number }): { quote: number; tokens: number } {
  const eth = Number(x.baseAmount) || 0, rest = 1 - INK_BUNDLE_BPS / 10_000;
  return { quote: x.side === "buy" ? eth / rest : eth * rest, tokens: Number(x.tokenAmount) || 0 };
}

/** Whether a wallet holds just what its own trades left it. When it does not, tokens came or went another way (a sweep, a
 *  payment, a trade the list does not have yet), and nobody can say from this list what the wallet gained. */
export const inkAddsUp = (bought: number, sold: number, held: number): boolean => Math.abs(bought - sold - held) <= 0.001 + bought * 1e-6;
