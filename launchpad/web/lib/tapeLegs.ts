// The trade list's rows (owner 2026-12-07: "on trades history, you gotta fix it"): ONE row per transaction, wallet and
// side. A Starknet swap routed through two pools (AVNU / Ekubo splits) comes back as one fill per pool: $76.36 in the
// main pool and $1.67 in a side pool were two rows of the same sell. The chart keeps the per-pool fills (it draws the
// main pool only); the list sums them. Pure; scripts/tape-legs.test.mjs.

export interface TapeLeg {
  time: number;
  side: "buy" | "sell" | string;
  priceUsd: number;
  tokenAmount: number;
  quoteAmount: number;
  valueUsd: number;
  trader: string;
  txHash: string;
  pool?: string;
}

/** A pool id's quote pair ("0xa:0xb:fee:..."): legs in the same pair share the quote asset. */
const pairOf = (pool?: string) => (pool ? pool.split(":").slice(0, 2).map((a) => a.toLowerCase().replace(/^0x0+/, "0x")).sort().join(":") : "");
/** A felt's one spelling (case and leading zeros vary between sources: a wallet's hash vs the store's padded one). */
const felt = (h: string) => { const x = String(h).toLowerCase(); return /^0x[0-9a-f]+$/.test(x) ? "0x" + (x.slice(2).replace(/^0+/, "") || "0") : x; };
const keyOf = (t: TapeLeg) => `${felt(t.txHash)}|${felt(String(t.trader))}|${t.side}`;
/** One leg's identity inside its row: the same fill reached twice (two copies of a poll, a hash spelled two ways) is
 *  counted once. (Every amount equal: a copy, not a second fill.) */
const legOf = (t: TapeLeg) => `${t.pool ?? ""}|${t.tokenAmount}|${t.quoteAmount}|${t.valueUsd}`;

/** Starknet double count (2026-12-12, STARKPerps tx 0x5d7a7c36…): one swap reached the store in TWO shapes. The market
 *  read (lib/server/starknet/market.ts tradesOf) stores ONE row per tx + side + quote with its `pool` id, already summed
 *  over every Swapped event of the tx; the launch read (lib/server/starknet/tape.ts launchMarket, used when the market
 *  read has no trades yet) stored one pool-less row PER Swapped event. The store keys rows by amount, so the 10 legs
 *  and their sum both stayed: $210 shown for $105 spent. Rule: a tx + side that has a pool-tagged row drops its
 *  pool-less rows (they are a subset of what that row already counts). Rows of other txs pass untouched, in order. */
export function dropLegCopies<T extends { txHash: string; side: string; pool?: string }>(trades: readonly T[]): T[] {
  const tagged = new Set<string>();
  for (const t of trades) if (t.pool && t.txHash) tagged.add(`${felt(t.txHash)}|${t.side}`);
  if (!tagged.size) return trades as T[];
  const out = trades.filter((t) => t.pool || !t.txHash || !tagged.has(`${felt(t.txHash)}|${t.side}`));
  return out.length === trades.length ? (trades as T[]) : out;
}

/** The stored Starknet tape, one row per user swap (read-time: rows already stored are fixed without rewriting them):
 *  dropLegCopies, then the pool-less legs left (the launch read's per-event rows, GeckoTerminal's) merged per tx +
 *  wallet + side: amounts summed, the price the effective one (USD / tokens, else quote-weighted), the latest time, a
 *  copy of the same leg counted once. Pool-tagged rows are never merged here (one per quote asset already; the list
 *  sums those, mergeTxLegs). Order: where each row's first leg was. */
export function oneRowPerSwap<T extends TapeLeg>(trades: readonly T[]): T[] {
  const kept = dropLegCopies(trades);
  const at = new Map<string, number>();
  const seen = new Map<number, Set<string>>();
  const out: T[] = [];
  let merged = false;
  for (const t of kept) {
    if (t.pool || !t.txHash) { out.push(t); continue; }
    const k = keyOf(t);
    const i = at.get(k);
    if (i === undefined) { at.set(k, out.length); seen.set(out.length, new Set([legOf(t)])); out.push(t); continue; }
    const legSet = seen.get(i)!;
    if (legSet.has(legOf(t))) { merged = true; continue; }
    legSet.add(legOf(t));
    merged = true;
    const a = out[i];
    const tokenAmount = a.tokenAmount + t.tokenAmount;
    const quoteAmount = a.quoteAmount + t.quoteAmount;
    const valueUsd = a.valueUsd > 0 && t.valueUsd > 0 ? a.valueUsd + t.valueUsd : 0;
    const priceUsd = valueUsd > 0 && tokenAmount > 0 ? valueUsd / tokenAmount
      : tokenAmount > 0 ? (a.priceUsd * a.tokenAmount + t.priceUsd * t.tokenAmount) / tokenAmount : a.priceUsd;
    out[i] = { ...a, tokenAmount, quoteAmount, valueUsd, priceUsd, time: Math.max(a.time, t.time) };
  }
  return merged || out.length !== trades.length ? out : (trades as T[]);
}

/** One row per transaction + wallet + side, in the input's order (where its first leg was). Token amounts and USD
 *  values add up (an unknown USD leg leaves the sum unknown: 0); quote amounts add up when every leg trades against
 *  the same quote asset (else 0, unknown); the price is the totals' (USD / tokens), else the first leg's. `legs` is how
 *  many fills the row stands for. A single-leg row comes back as the same object. (A tx's pool-less copies of a
 *  pool-tagged row are dropped first: dropLegCopies.) */
export function mergeTxLegs<T extends TapeLeg>(input: readonly T[]): (T & { legs?: number })[] {
  const trades = dropLegCopies(input);
  const at = new Map<string, number>();
  const seen = new Map<number, Set<string>>();
  const out: (T & { legs?: number })[] = [];
  for (const t of trades) {
    const k = keyOf(t);
    const i = at.get(k);
    if (i === undefined) { at.set(k, out.length); seen.set(out.length, new Set([legOf(t)])); out.push(t); continue; }
    const legSet = seen.get(i)!;
    if (legSet.has(legOf(t))) continue; // the same fill again: never summed twice
    legSet.add(legOf(t));
    const a = out[i];
    const legs = (a.legs ?? 1) + 1;
    const tokenAmount = a.tokenAmount + t.tokenAmount;
    const valueUsd = a.valueUsd > 0 && t.valueUsd > 0 ? a.valueUsd + t.valueUsd : 0;
    const sameQuote = pairOf(a.pool) === pairOf(t.pool);
    const quoteAmount = sameQuote && a.quoteAmount > 0 && t.quoteAmount > 0 ? a.quoteAmount + t.quoteAmount : 0;
    const priceUsd = valueUsd > 0 && tokenAmount > 0 ? valueUsd / tokenAmount : a.priceUsd;
    out[i] = { ...a, legs, tokenAmount, valueUsd, quoteAmount, priceUsd, time: Math.max(a.time, t.time), pool: sameQuote ? a.pool : undefined };
  }
  return out;
}

/** The list's rows, newest first: the newest `n` merged rows of an oldest-first tape. */
export function tapeRows<T extends TapeLeg>(oldestFirst: readonly T[], n: number): (T & { legs?: number })[] {
  return mergeTxLegs(oldestFirst).slice(-n).reverse();
}
