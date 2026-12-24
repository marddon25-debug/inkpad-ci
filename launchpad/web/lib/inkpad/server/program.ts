import "server-only";
// A v4 pool can run on a program of its own: it sees every trade, and may take a part of it. Some of them are shells: whoever holds the
// key to one can put another program inside at any time. On 2026-12-24 one such shell stood behind the main pools of seven of the 70
// busiest tokens, and one signature was enough to change it. A test trade tells what is inside today and nothing about tomorrow, so
// the page of such a token says it.
//
// Tested in scripts/inkpad-second-market.test.mjs.
import { within } from "../../within";
import { node } from "./poolState";

/** Where a shell writes down what is inside, or who tells it (ERC-1967: the hash of "eip1967.proxy.implementation" and of
 *  "eip1967.proxy.beacon", each less one). */
const INSIDE = ["0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50"] as const;
const known = new Map<string, boolean>(), asking = new Map<string, Promise<boolean>>();

/** Whether the program at this address can be replaced. Also false while no node has said so: it is asked again at the next look. */
export async function canBeReplaced(program: string): Promise<boolean> {
  const a = program.toLowerCase(), was = known.get(a);
  if (was !== undefined) return was;
  let now = asking.get(a);
  if (!now) {
    now = Promise.all(INSIDE.map((slot) => node().getStorageAt({ address: a as `0x${string}`, slot }))).then((said) => {
      if (said.some((x) => x === undefined)) return false;
      const is = said.some((x) => BigInt(x!) > 0n);
      known.set(a, is);
      return is;
    }).finally(() => asking.delete(a));
    asking.set(a, now);
  }
  return within(now, 800).catch(() => false);
}
