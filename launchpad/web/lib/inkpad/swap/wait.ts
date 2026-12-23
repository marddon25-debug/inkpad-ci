"use client";
// The receipt of a transaction this browser's wallet has just sent, from whichever of Ink's nodes has it first.
import { toHex, type Address, type Hex, type TransactionReceipt } from "viem";
import { witnesses } from "./ask";
import { firstGood } from "./race";
import { firstReceipt, type WaitOptions } from "./receipt";

/** A node that is silent for so long brings in the next one. */
const HEAD_START_MS = 400;

/** Resolves with the receipt, whatever it says (read `status`), and rejects with NotSeenYet when there is still none after
 *  two minutes. A line that breaks in between is not an end. */
export const inkReceipt = (hash: Hex, o: WaitOptions = {}): Promise<TransactionReceipt> => firstReceipt(hash, witnesses(), o);

/** How many transactions the wallet has on the chain: asked for while the wallet's window is open, it tells afterwards a
 *  transaction that was replaced, or one that went out although the wallet's answer was an error. null = not read. */
export const sentSoFar = (who: Address): Promise<number | null> => firstGood(witnesses().map((w) => async () => {
  const n = await w.ask("eth_getTransactionCount", [who, "latest"]);
  if (typeof n !== "string" || !Number.isFinite(Number(n))) throw new Error("No count.");
  return Number(n);
}), HEAD_START_MS).catch(() => null);

/** The wallet answered with an error that is not a refusal. Whether it has sent all the same: its count is read for a few
 *  seconds. */
export async function sentAnyway(who: Address, before: number | null, forMs = 6_000): Promise<boolean> {
  if (before === null) return false;
  for (const end = Date.now() + forMs; Date.now() < end; await new Promise((r) => setTimeout(r, 800))) {
    const n = await sentSoFar(who);
    if (n !== null && n > before) return true;
  }
  return false;
}

/** An event that the call leaves when it lands: where, and the words that name the wallet. */
export interface Mark { address: Address; topics: (Hex | null)[] }
/** A call the wallet sent without naming its transaction: found by its mark since the moment `since`, and known by the call it
 *  carries (a smart account's stands inside its carrier's). null: it is not there. Throws when no node says. */
const callSeen = (mark: Mark, data: Hex, since: number): Promise<Hex | null> => firstGood(witnesses().map((w) => async () => {
  const head = Number(await w.ask("eth_blockNumber", [])), back = Math.ceil((Date.now() - since) / 1000) + 3; // (a block a second)
  const logs = (await w.ask("eth_getLogs", [{ ...mark, fromBlock: toHex(Math.max(0, head - back)), toBlock: toHex(head) }])) as { transactionHash: Hex }[];
  for (const hash of [...new Set(logs.map((l) => l.transactionHash).reverse())].slice(0, 6)) {
    const tx = (await w.ask("eth_getTransactionByHash", [hash])) as { input?: string } | null;
    if (tx?.input?.toLowerCase().includes(data.slice(2).toLowerCase())) return hash;
  }
  return null;
}), 2 * HEAD_START_MS);

/** Whether the account sends its transactions itself. A smart account's are carried by somebody else, and its own count says nothing
 *  of them. null = not read. */
const sendsItself = (who: Address): Promise<boolean | null> => firstGood(witnesses().map((w) => async () => {
  const code = await w.ask("eth_getCode", [who, "latest"]);
  if (typeof code !== "string") throw new Error("No answer.");
  return code === "0x";
}), HEAD_START_MS).catch(() => null);

const LOOK_MS = 6_000, AWAY_MS = 30_000;
/** The wallet's answer was an error and no refusal. What it did with the call: its transaction, "no" when nothing went out, or
 *  null when that cannot be known (no line, no count from before, or something went out that left no mark: never told as "not
 *  sent"). `count`: how many transactions the wallet had when it was asked. */
export async function sentUnnamed(who: Address, call: { data: Hex; mark: Mark }, count: number | null, since: number): Promise<Hex | "no" | null> {
  const itself = sendsItself(who);
  for (const began = Date.now(); ; await new Promise((r) => setTimeout(r, 800))) {
    const at = Date.now() - began, [n, hash] = await Promise.all([sentSoFar(who), callSeen(call.mark, call.data, since).catch(() => undefined)]);
    if (hash) return hash;
    // (a block takes a second, and a wallet may send a moment after its error; a node that is behind is asked again)
    if (at >= LOOK_MS && n !== null && hash === null) {
      if (count === null || n > count) return null;
      if (n === count) return (await itself) ? "no" : null;
    }
    if (at >= AWAY_MS) return null;
  }
}
