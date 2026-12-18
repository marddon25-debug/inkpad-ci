// Which of a network's holdings the portfolio shows first (2026-11-11). An Elysium wallet can have received thousands of
// tokens (one wallet: 3,286, nearly all airdropped spam), and every one with a balance was a row. Now:
//   - a row's value is balance x price, CAPPED at its pool's liquidity: a spam token's price is real but nobody can sell
//     into a $2 pool for $40,000, so it is worth at most the pool;
//   - shown first: our own launches, stocks, and anything worth at least DUST_USD, by value (then balance); at most
//     MAX_SHOWN of them;
//   - the rest (dust, unpriced, over the cap) is counted behind "Show all", never dropped.
// Pure: the portfolio page and scripts/wallet-reflect.test.mjs use it.

export const DUST_USD = 0.01;
export const MAX_SHOWN = 25;

export interface RankRow {
  address: string;
  balance: number;
  /** USD per token, when known */
  priceUsd?: number | null;
  /** the pool's liquidity in USD, when known (caps the value) */
  liqUsd?: number | null;
  /** another launchpad's token (not one of ours) */
  external?: boolean;
  /** a stock (Uni stock / tokenized stock): always listed */
  stock?: boolean;
}

/** USD value: balance x price, capped at the pool's liquidity when that is known. 0 = no price. */
export function valueOf(r: RankRow): number {
  const p = r.priceUsd ?? 0;
  if (!(p > 0) || !(r.balance > 0)) return 0;
  const v = r.balance * p;
  return r.liqUsd != null && r.liqUsd >= 0 ? Math.min(v, r.liqUsd) : v;
}

export function rankHoldings<T extends RankRow>(rows: readonly T[], maxShown = MAX_SHOWN): { shown: (T & { valueUsd: number })[]; hidden: (T & { valueUsd: number })[] } {
  const all = rows.map((r) => ({ ...r, valueUsd: valueOf(r) }));
  const keep = (r: (typeof all)[number]) => !r.external || r.stock || r.valueUsd >= DUST_USD;
  const byValue = (a: (typeof all)[number], b: (typeof all)[number]) => b.valueUsd - a.valueUsd || b.balance - a.balance;
  const first = all.filter(keep).sort(byValue);
  const rest = all.filter((r) => !keep(r)).sort(byValue);
  return { shown: first.slice(0, maxShown), hidden: [...first.slice(maxShown), ...rest] };
}
