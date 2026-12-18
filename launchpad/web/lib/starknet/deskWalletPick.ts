// The bundle desk's wallet list: rank and pick by size (owner 2026-12-12: "rank them based on the amount they hold in
// tokens or strk .. size pick, like select wallets that are within a certain range"). Pure, exact: balances are bigint
// base units and every bound is parsed to base units (never a float compare that is off at the edges). A wallet whose
// balance didn't read is never inside a range nor in a top / bottom pick, and sorts last. scripts/desk-wallet-pick.test.mjs.

export type WalletSort = "default" | "tokens-desc" | "tokens-asc" | "strk-desc" | "strk-asc";
export type SizeBasis = "tokens" | "strk" | "pct";
export interface PickBal { ok: boolean; quote: bigint; tokens: bigint }
export const STRK_DECIMALS = 18;
/** % of supply bounds are exact to this many decimals (0.000001%) */
const PCT_DP = 6;

/** A decimal string ("1,234.5", "0.25", "1e3" is refused) in base units, exactly; null = not a number. Extra decimals
 *  past `decimals` are cut (never rounded up). */
export function toBase(input: string, decimals: number): bigint | null {
  const s = String(input ?? "").trim().replace(/[,_\s]/g, "");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [i, f = ""] = s.split(".");
  const frac = (f + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt(frac || "0");
}

/** The wallet's amount on a basis, scaled so it compares exactly with the bounds (see `bounds`); null = unknown. */
function amountOf(b: PickBal | undefined, basis: SizeBasis): bigint | null {
  if (!b || !b.ok) return null;
  return basis === "strk" ? b.quote : b.tokens;
}

/** Min / max as base units of the basis. % of supply: the bound in tokens is supply * pct / 100, kept exact by
 *  comparing balance * 100 * 10^PCT_DP against supply * pct-units (done in `inRange`). */
export interface Bounds { basis: SizeBasis; lo: bigint | null; hi: bigint | null }
export function bounds(basis: SizeBasis, min: string, max: string, tokenDecimals: number): Bounds | { error: string } {
  const d = basis === "strk" ? STRK_DECIMALS : basis === "tokens" ? tokenDecimals : PCT_DP;
  const lo = min.trim() ? toBase(min, d) : null;
  const hi = max.trim() ? toBase(max, d) : null;
  if ((min.trim() && lo === null) || (max.trim() && hi === null)) return { error: "Type numbers like 1000 or 0.5" };
  if (lo === null && hi === null) return { error: "Type a min, a max, or both" };
  if (lo !== null && hi !== null && lo > hi) return { error: "The min is above the max" };
  if (basis === "pct" && hi !== null && hi > 100n * 10n ** BigInt(PCT_DP)) return { error: "A share of supply is at most 100%" };
  return { basis, lo, hi };
}

/** Inside [lo, hi], both inclusive (a missing bound is open). `supply`: the token's total supply in base units, needed
 *  for the % basis (null there = nothing is in range). */
export function inRange(b: PickBal | undefined, r: Bounds, supply: bigint | null): boolean {
  const a = amountOf(b, r.basis);
  if (a === null) return false;
  if (r.basis === "pct") {
    if (!supply || supply <= 0n) return false;
    const lhs = a * 100n * 10n ** BigInt(PCT_DP); // balance as pct-units * supply
    if (r.lo !== null && lhs < supply * r.lo) return false;
    if (r.hi !== null && lhs > supply * r.hi) return false;
    return true;
  }
  if (r.lo !== null && a < r.lo) return false;
  if (r.hi !== null && a > r.hi) return false;
  return true;
}

/** The wallets in order: the desk's own (default) or by a balance; unknown balances last, ties in the desk's order. */
export function sortWallets<W extends { address: string }>(wallets: readonly W[], balOf: (a: string) => PickBal | undefined, sort: WalletSort): W[] {
  if (sort === "default") return [...wallets];
  const basis: SizeBasis = sort.startsWith("tokens") ? "tokens" : "strk";
  const desc = sort.endsWith("desc");
  return wallets.map((w, i) => ({ w, i, a: amountOf(balOf(w.address), basis) })).sort((x, y) => {
    if (x.a === null || y.a === null) return x.a === null && y.a === null ? x.i - y.i : x.a === null ? 1 : -1;
    if (x.a === y.a) return x.i - y.i;
    return (desc ? y.a > x.a : x.a > y.a) ? 1 : -1;
  }).map((x) => x.w);
}

/** The top / bottom `n` wallets by a basis (% of supply ranks as tokens), known balances only. */
export function pickEdge<W extends { address: string }>(wallets: readonly W[], balOf: (a: string) => PickBal | undefined, basis: SizeBasis, n: number, end: "top" | "bottom"): W[] {
  const known = wallets.filter((w) => amountOf(balOf(w.address), basis) !== null);
  const s = sortWallets(known, balOf, `${basis === "strk" ? "strk" : "tokens"}-${end === "top" ? "desc" : "asc"}`);
  return s.slice(0, Math.max(0, Math.floor(n)));
}

/** Totals of a set of wallets (known balances only). */
export function totalsOf<W extends { address: string }>(wallets: readonly W[], balOf: (a: string) => PickBal | undefined): { quote: bigint; tokens: bigint; unknown: number } {
  let quote = 0n, tokens = 0n, unknown = 0;
  for (const w of wallets) { const b = balOf(w.address); if (b?.ok) { quote += b.quote; tokens += b.tokens; } else unknown++; }
  return { quote, tokens, unknown };
}
