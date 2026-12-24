// The houses on Ink whose pools work the way Uniswap v4's do. Each has one contract that holds all of its pools (the manager)
// and a router of its own, and a router only trades in the pools of its own house: a way never goes through two of them.
//
//   Uniswap    what a way means when it names no house.
//   Calamari   a second house on the same program. 12 of the 70 busiest tokens on Ink have their main pool there, and for
//              most of them it is the only one worth trading in (measured 2026-12-24).
//
// A way names a house and never an address: the addresses are only taken from here. Calamari's are the ones it states itself
// (docs.calamari.trade/contracts/addresses, read 2026-12-24). Its router, its quoter and its manager are verified at Sourcify,
// and the router and the view both answer with this manager. It takes trades from anybody and holds nothing between them.
//
// Pure, nothing is asked here. Tested in scripts/inkpad-calamari.test.mjs, and played on Ink for 12 tokens (nothing signed).
import type { Address } from "viem";
import { UNI_ROUTER } from "../oneStep";

export type House = "calamari";
export interface Doors {
  /** holds every pool of the house, and writes its trades down */ manager: Address; router: Address; /** answers what a pool's price and depth are */ view: Address;
  /** Its router is a newer one, and wants one word more in every swap: the least price of that step. Sent without it, a swap is
   *  not turned back but read wrongly: the word where the pool's own data begins is taken for a price. */
  newer: boolean;
}
export const UNISWAP: Doors = { manager: "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32", router: UNI_ROUTER, view: "0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990", newer: false };
export const HOUSES: Readonly<Record<House, Doors & { name: string }>> = {
  calamari: { name: "Calamari", manager: "0x6E4723A612831AfB9f5B2a5aE22723c37aAB9560", router: "0x88B60D8d91457C297D50f3739481Db10c9097e5C", view: "0x9Bf3f07e41e05D658248467760C745E278EF6211", newer: true },
};

/** The contracts of a way's house. */
export function doorsOf(house?: House): Doors {
  if (!house) return UNISWAP;
  if (!Object.keys(HOUSES).includes(house)) throw new Error("This page does not know that exchange. Load it again.");
  return HOUSES[house];
}
/** The house (other than Uniswap) that opens its pools at this manager. undefined = none that is traded in here. */
export const houseAt = (manager: string): House | undefined => (Object.keys(HOUSES) as House[]).find((h) => HOUSES[h].manager.toLowerCase() === manager.toLowerCase());
