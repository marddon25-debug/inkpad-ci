// Which ways lead from ETH to a token, out of all the pools it is in. Only who is worth trying: whether one of them really
// buys AND sells is played through on the chain afterwards (lib/inkpad/server/market.ts), never taken from its price.
// Pure. Tested in scripts/inkpad-swap.test.mjs.
import type { Address } from "viem";
import type { House } from "./houses";
import { across, coinsOf, ETH, WETH, type Hop, type Route } from "./route";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const hub = (currency0: Address, currency1: Address): Hop => ({ v: 4, key: { currency0, currency1, fee: 8_388_608, tickSpacing: 1, hooks: "0xe449E013004DB4a5681E9622ca10c5Ba0eA610cc" } });
export const USDC: Address = "0x2D270e6886d130D724215A266106e6832161EAEd", USDT0: Address = "0x0200C29006150606B650577BBE7B6248F58470c1", USDG: Address = "0xe343167631d89B6Ffc58B88d6b7fB0228795491D",
  KBTC: Address = "0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98", WSPYX: Address = "0xE7E553Cd128F0011777323A0b44a7b96EA1CB540";
/** From ETH to the coins that tokens on Ink are paired with, through the deepest pool of each step (measured 2026-12-22). */
export const TO_COIN: readonly { coin: Address; symbol: string; decimals: number; hops: readonly Hop[] }[] = [
  { coin: USDC, symbol: "USDC", decimals: 6, hops: [hub(USDC, WETH)] },
  { coin: USDT0, symbol: "USDT0", decimals: 6, hops: [hub(USDT0, WETH)] },
  { coin: KBTC, symbol: "kBTC", decimals: 8, hops: [hub(WETH, KBTC)] },
  { coin: USDG, symbol: "USDG", decimals: 6, hops: [hub(USDC, WETH), hub(USDC, USDG)] },
  { coin: WSPYX, symbol: "wSPYx", decimals: 18, hops: [hub(USDC, WETH), hub(USDC, USDG), hub(USDG, WSPYX)] },
];
/** The routers of the small exchanges, by the factory their pairs come from. Each names that factory itself. */
export const V2_ROUTERS: readonly { factory: Address; router: Address; name: string }[] = [
  { factory: "0x458C5d5B75ccBA22651D2C5b61cB1EA1e0b0f95D", router: "0xA8C1C38FF57428e5C3a34E0899Be5Cb385476507", name: "InkySwap" },
  { factory: "0x6c86ab200661512fDBd27Da4Bb87dF15609A2806", router: "0x9b17690dE96FcFA80a3acaEFE11d936629cd7a77", name: "DyorSwap" },
];

/** A pool as the token list keeps it. */
export type Pool = { v: 4; key: Extract<Hop, { v: 4 }>["key"]; /** not one of Uniswap's own */ house?: House } | { v: 3; pool: Address; a: Address; b: Address; fee: number } | { v: 2; pair: Address; a: Address; b: Address; factory: Address };

export const houseOf = (p: Pool): House | undefined => (p.v === 4 ? p.house : undefined);
/** A way through these pools of one house, this one last. (In another house than Uniswap a sale pays after the swap: every token
 *  of the 12 tried there took it, and 9 of them take nothing else.) */
export const wayBy = (token: Address, lead: readonly Hop[], p: Exclude<Pool, { v: 2 }>): Route => {
  const house = houseOf(p);
  return { via: "uni", token, hops: [...lead, p.v === 4 ? { v: 4, key: p.key } : p], ...(house ? { house, after: true } : {}) };
};

/** The way through this pool, or null when no way from ETH reaches its other coin. */
export function wayThrough(token: Address, p: Pool): Route | null {
  if (p.v === 2) {
    const other = same(p.a, token) ? p.b : same(p.b, token) ? p.a : null, x = V2_ROUTERS.find((r) => same(r.factory, p.factory));
    return other && x && same(other, WETH) ? { via: "v2", token, router: x.router, pair: p.pair, path: [WETH, token] } : null;
  }
  if (!coinsOf(p).some((c) => same(c, token))) return null;
  const other = across(p, token);
  if (same(other, ETH) || same(other, WETH)) return wayBy(token, [], p);
  // (the known ways to the other coins are Uniswap's, and no router goes through two houses)
  const lead = houseOf(p) ? undefined : TO_COIN.find((c) => same(c.coin, other));
  // (a way that would use the very same pool twice is none: the token is one of the coins on the way)
  if (!lead || lead.hops.some((h) => coinsOf(h).some((c) => same(c, token)))) return null;
  return wayBy(token, lead.hops, p);
}
/** The way to one of those coins itself. */
export const wayToCoin = (coin: Address): Route | null => { const c = TO_COIN.find((x) => same(x.coin, coin)); return c ? { via: "uni", token: c.coin, hops: c.hops } : null; };
