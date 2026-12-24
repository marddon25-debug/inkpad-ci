// What an amount of a coin is worth in dollars. Pure.
import type { Coin } from "./chains";

/** Prices of the coins, by the name the chain table uses; 0 or nothing = not known. */
export type Prices = Readonly<Record<string, number | undefined>>;
export function worth(coin: Coin | undefined, units: bigint, p: Prices): number | null {
  const one = !coin ? undefined : coin.usd === 1 ? 1 : p[coin.usd ?? coin.symbol];
  return coin && one ? (Number(units) / 10 ** coin.decimals) * one : null;
}
