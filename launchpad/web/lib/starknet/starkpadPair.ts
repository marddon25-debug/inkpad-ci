// $STARKPAD as a launch pair (owner 2026-12-11), and "free for STARKPad-paired launches".
// OPEN since 2026-12-14 (owner: "there will be no migration, so open it from now"): the pair is the current token in
// lib/starknet/starkpadPair.json, on by default. Kill switch / waiver:
//   NEXT_PUBLIC_STARKPAD_PAIR=0       close the pair again (unset or anything else = open)
//   NEXT_PUBLIC_STARKPAD_PAIR_FREE=1  waive every STARKPad-controlled fee for a launch paired with that token (OFF)
// Pro (pool) launches only: the curve pad v1 is fixed to STRK (it would need the owner's set_quote).
// The waiver keys on the exact on-chain address of the pool's quote token (a felt compare), never a name or symbol:
// a launch's quote is fixed in its Ekubo pool key at creation and cannot be changed or claimed later.
// Pure and import-light (the JSON only): browser, server and node:test.
import PAIR from "./starkpadPair.json";

export type PairConfig = { token: string; symbol: string; decimals: number };
const felt = (v: unknown): bigint | null => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v.trim())) return null;
  const n = BigInt(v.trim());
  return n > 0n && n < 1n << 251n ? n : null;
};

/** Pure: the pair token a config + flag give (null = no $STARKPAD pair: flag off, or no valid address). */
export function pairTokenOf(cfg: Partial<PairConfig> | null | undefined, flag: boolean): string | null {
  if (!flag || !cfg) return null;
  const t = felt(cfg.token);
  if (t === null) return null;
  return "0x" + t.toString(16).padStart(64, "0");
}

export const PAIR_ON = process.env.NEXT_PUBLIC_STARKPAD_PAIR !== "0";
export const PAIR_FREE_ON = process.env.NEXT_PUBLIC_STARKPAD_PAIR_FREE === "1";
/** The $STARKPAD pair token in use, or null (closed with NEXT_PUBLIC_STARKPAD_PAIR=0). */
export const STARKPAD_PAIR: string | null = pairTokenOf(PAIR as PairConfig, PAIR_ON);

/** Pure: whether `quote` (a pool's quote token, as read on chain or from the pool key) is the configured pair token. */
export function isPairToken(quote: string | null | undefined, pair: string | null = STARKPAD_PAIR): boolean {
  if (!pair || !quote) return false;
  const q = felt(quote);
  return q !== null && q === BigInt(pair);
}

/** Every STARKPad-controlled fee, as it applies to one launch / one token's trades (bps; null = unchanged, the normal
 *  rate applies). What cannot be waived is not here: network gas, the pool's fee tier (paid to the creator / holders /
 *  LP, not to STARKPad) and a creator's own tax. */
export type FeeWaiver = { supplyShareBps: 0; platformFeeBps: 0; appSwapBps: 0; bundleFeeBps: 0; toolFeeBps: 0 };
const ZERO: FeeWaiver = { supplyShareBps: 0, platformFeeBps: 0, appSwapBps: 0, bundleFeeBps: 0, toolFeeBps: 0 };

/** Pure: the waiver for a launch / token whose pool quote is `quote`, or null (not paired, or the free flag off). */
export function pairFeeWaiver(quote: string | null | undefined, o: { pair?: string | null; free?: boolean } = {}): FeeWaiver | null {
  const free = o.free ?? PAIR_FREE_ON;
  const pair = o.pair === undefined ? STARKPAD_PAIR : o.pair;
  return free && isPairToken(quote, pair) ? ZERO : null;
}

/** The fee a caller would charge, after the waiver: `normal` unless the token is STARKPad-paired and free is on. */
export function feeAfterWaiver(kind: keyof FeeWaiver, normal: number, quote: string | null | undefined, o: { pair?: string | null; free?: boolean } = {}): number {
  const w = pairFeeWaiver(quote, o);
  return w ? w[kind] : normal;
}
