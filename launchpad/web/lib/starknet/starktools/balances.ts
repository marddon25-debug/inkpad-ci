// StarkTools balance checker: what up to 500 Starknet wallets hold of STRK, ETH, USDC and one token of the user's
// choice, read through the multicall (one starknet_call per 50 wallets per token). Read-only; no wallet needed.
// An unread balance is null and prints "-", never 0. Pure (scripts/starktools.test.mjs).
import { SEL_BALANCE_OF, u256Of, type ViewCall } from "./multicall";
import { rawToDec, toCsv } from "./addresses";

export interface BalToken { address: string; symbol: string; decimals: number }
export interface BalRow { address: string; raws: (bigint | null)[] }

export function balanceReads(owners: readonly string[], tokens: readonly BalToken[]): ViewCall[] {
  return tokens.flatMap((t) => owners.map((o) => ({ to: t.address, selector: SEL_BALANCE_OF, calldata: [o] })));
}

/** Answers back into one row per owner (token order as asked). */
export function balanceRows(owners: readonly string[], tokens: readonly BalToken[], rets: readonly (string[] | null)[]): BalRow[] {
  return owners.map((address, i) => ({ address, raws: tokens.map((_, k) => u256Of(rets[k * owners.length + i])) }));
}

/** Per token: the sum of what was read, and how many reads are missing (a total with a miss is "at least"). */
export function totals(rows: readonly BalRow[], tokens: readonly BalToken[]): { raw: bigint; unread: number }[] {
  return tokens.map((_, k) => rows.reduce((a, r) => (r.raws[k] === null ? { raw: a.raw, unread: a.unread + 1 } : { raw: a.raw + (r.raws[k] as bigint), unread: a.unread }), { raw: 0n, unread: 0 }));
}

/** The CSV: address and an exact amount per token ("-" when unread). Addresses and amounts only. */
export function balancesCsv(rows: readonly BalRow[], tokens: readonly BalToken[]): string {
  return toCsv(["address", ...tokens.map((t) => t.symbol)], rows.map((r) => [r.address, ...r.raws.map((v, k) => (v === null ? "-" : rawToDec(v, tokens[k].decimals)))]));
}

/** Sort: by one token's balance, largest first (unread last), else the input order. */
export function sortRows(rows: readonly BalRow[], by: number | null): BalRow[] {
  if (by === null) return [...rows];
  return [...rows].sort((a, b) => {
    const x = a.raws[by], y = b.raws[by];
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return y > x ? 1 : y < x ? -1 : 0;
  });
}
