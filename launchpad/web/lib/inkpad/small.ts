// A client for one node, with the questions this site asks and no others.
//
// viem's own reading client (`createPublicClient`, wagmi's `getPublicClient`) brings every question there is along: names, their
// pictures, signature checks and the curve they are checked on. That was 198 KB of script (94 KB over the line) which the trade
// box, the creator's card and the rewards card all waited for on a phone, to ask what a wallet holds. Each question here is
// viem's own; only the list is shorter. A question that is missing is added to ASKS: scripts/inkpad-small.test.mjs reads the
// files that are handed this client, and names one that asks for something it has not got.
import type { Client, PublicClient } from "viem";
import {
  call, estimateFeesPerGas, estimateGas, getBalance, getBlock, getBlockNumber, getCode, getGasPrice, getTransaction, getTransactionCount,
  getTransactionReceipt, readContract, sendRawTransaction, simulateContract,
} from "viem/actions";

const ASKS = {
  call, estimateFeesPerGas, estimateGas, getBalance, getBlock, getBlockNumber, getCode, getGasPrice, getTransaction, getTransactionCount,
  getTransactionReceipt, readContract, sendRawTransaction, simulateContract,
};
export type Small = Pick<PublicClient, keyof typeof ASKS | "request">;

const made = new WeakMap<object, Small>();
/** `client` with the questions above on it (one and the same for the same client). */
export function small(client: unknown): Small {
  const plain = client as Client, has = made.get(plain);
  if (has) return has;
  const own = plain.extend((c) => Object.fromEntries(Object.entries(ASKS).map(([name, ask]) =>
    [name, (what?: unknown) => (ask as (c: unknown, what?: unknown) => unknown)(c, what)])) as never) as unknown as Small;
  made.set(plain, own);
  return own;
}
