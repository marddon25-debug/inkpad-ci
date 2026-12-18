// The pairs a NEW launch may use (2026-12-13; owner: "add STARKPAD as a pair for new deployed tokens"). Separate from
// LAUNCH_QUOTES on purpose: LAUNCH_QUOTES (through EXTRA_QUOTES) drives every token's market read, and $STARKPAD
// joining that list would add a pool lookup to each read and make the token a "major" in the terminal.
//
// OPEN since 2026-12-14 (owner: no migration): the pair comes from lib/starknet/starkpadPair.ts (the current token in
// starkpadPair.json; NEXT_PUBLIC_STARKPAD_PAIR=0 closes it, then LAUNCH_PAIRS === LAUNCH_QUOTES again). Market reads
// add it only for launches paired with it (lib/server/starknet/market.ts pairQuotesFor), not for every token.
//
// The live lockers (cairo/starkpad locker.cairo, buyback_locker.cairo) take any quote; they only check that the token's
// reward asset is the pool's other side, which the planner sets from the pair. Curve pads are fixed to STRK.
// Pure: browser, server and node:test (scripts/starknet-launch-pairs.test.mjs).
import { LAUNCH_QUOTES, type SnToken } from "./constants";
import PAIR from "./starkpadPair.json";
import { STARKPAD_PAIR } from "./starkpadPair";

const felt = (a: string) => {
  try {
    return BigInt(a);
  } catch {
    return -1n;
  }
};

/** Pure: the launch pair list for a resolved pair token (null = the quotes as they are). STRK stays first (the
 *  default); the $STARKPAD pair goes second. A pair already listed, or with a clashing symbol, is not added twice. */
export function launchPairs(pair: string | null, cfg: { symbol: string; decimals: number } = PAIR, base: readonly SnToken[] = LAUNCH_QUOTES): SnToken[] {
  const list = [...base];
  if (!pair || felt(pair) <= 0n) return list;
  if (list.some((q) => felt(q.address) === felt(pair) || q.symbol.toUpperCase() === cfg.symbol.toUpperCase())) return list;
  const t: SnToken = { address: "0x" + felt(pair).toString(16).padStart(64, "0"), symbol: cfg.symbol, name: "STARKPad", decimals: cfg.decimals };
  return [list[0], t, ...list.slice(1)];
}

/** What a new launch may pair with right now (STRK, $STARKPAD, then LAUNCH_QUOTES; === LAUNCH_QUOTES when closed). */
export const LAUNCH_PAIRS: SnToken[] = launchPairs(STARKPAD_PAIR);

/** A launch's pair token by its on-chain address (felt compare), or undefined. For readers of existing launches. */
export const launchPairOf = (address: string | null | undefined): SnToken | undefined => {
  if (!address) return undefined;
  const a = felt(address);
  return a > 0n ? LAUNCH_PAIRS.find((q) => felt(q.address) === a) : undefined;
};

/** True when `address` is the $STARKPAD pair (false while closed). */
export const isStarkpadPair = (address: string | null | undefined, pair: string | null = STARKPAD_PAIR) => !!pair && !!address && felt(address) === felt(pair);
