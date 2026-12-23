"use client";
// For everything the connected wallet sends where a second press would pay a second time: a launch, a multisend, the bundle's
// funding, payouts. A transaction that has a hash is asked after as long as it takes: after a while without an answer the page
// says "Sent, Ink has not confirmed it yet" with the link, keeps its button shut, and goes on asking. Only a receipt opens it
// again, or another transaction that went in its place. Tested in scripts/inkpad-launchfix.test.mjs.
import { toHex, zeroHash, type Address, type Hex, type TransactionReceipt } from "viem";
import { inkHas } from "./bundleChain";
import { timeOfBlock } from "./nodes";
import { firstNode, witnesses } from "./swap/ask";
import { carriedFor, isNotSeenYet, landed } from "./swap/receipt";
import { inkReceipt, sentAnyway, sentSoFar } from "./swap/wait";

/** So long without an answer is unusual on a chain with a block a second. */
export const LATE_MS = 15_000;
export const INK_LATE = "Sent, Ink has not confirmed it yet.";

/** The receipt, whatever it says (read `status`). `onLate`: told true when it is late, and false when a late one is known.
 *  `from` and `count`: the wallet and how many transactions it had sent before, which tell one that was replaced from one that
 *  is slow. */
export async function inkOutcome(hash: Hex, o: { onLate?: (late: boolean) => void; from?: Address; count?: number | null } = {}): Promise<TransactionReceipt> {
  let late = false;
  try {
    for (;;) {
      try { return await inkReceipt(hash, { ...(late ? {} : { giveUpMs: LATE_MS }), ...(o.from && typeof o.count === "number" ? { from: o.from, nonce: o.count } : {}) }); }
      catch (e) {
        if (!isNotSeenYet(e)) throw e;
        // (its number is taken and no node has it: another one went in its place. One of them still has it: the number was read too early)
        if (e.replaced && !(await inkHas(hash, firstNode()))) throw e;
        if (!late) o.onLate?.(true);
        late = true;
      }
    }
  } finally { if (late) o.onLate?.(false); }
}

const REFUSED = /user rejected|rejected the request|user denied|denied transaction|cancell?ed/i;
export const inkRefused = (e: unknown): boolean => {
  for (let x = e as { message?: string; code?: number; cause?: unknown } | undefined, i = 0; x && i < 6; x = x.cause as typeof x, i++) if (x.code === 4001 || REFUSED.test(String(x.message ?? ""))) return true;
  return false;
};

/** The wallet named no transaction, and yet one went out. */
export class SentAnyway extends Error {
  constructor() { super("Your wallet answered with an error, but it sent a transaction. Look at your balance before you try again."); this.name = "SentAnyway"; }
}

/** Asks the wallet to send something. An answer that is an error and no refusal is looked into: a phone's wallet app whose line
 *  to the page broke has often sent it all the same. `count` is for inkOutcome. */
export async function inkAsk(owner: Address, ask: () => Promise<Hex>): Promise<{ hash: Hex; count: number | null }> {
  const count = sentSoFar(owner); // (on its way while the wallet opens)
  try { const hash = await ask(); return { hash, count: await count }; }
  catch (e) {
    if (!inkRefused(e) && (await sentAnyway(owner, await count, 3_500))) throw new SentAnyway();
    throw e;
  }
}

export interface InkSending {
  /** the wallet has named its transaction (`count` is for inkOutcome) */
  onSent?: (hash: Hex, count: number | null) => void;
  /** it is on its way and Ink has not answered for a while; null: now it has */
  onLate?: (hash: Hex | null) => void;
}
/** A smart account's call of a setting names no wallet in its events, but the contract it was for has left one: it got there.
 *  (With a line that names the wallet added, only the entry point's own "failed" makes `carriedFor` say no.) */
const gotThere = (r: TransactionReceipt, owner: Address, by: readonly Address[]) =>
  r.status === "success" && r.logs.some((l) => by.some((a) => a.toLowerCase() === l.address.toLowerCase())) && carriedFor({ logs: [...r.logs, { ...r.logs[0], topics: [zeroHash, inkWord(owner)] }] }, owner);
/** One transaction to `to`: asked for, and waited for until Ink has answered. Throws when it was turned back. `by`: the contracts
 *  whose events show that it got there, when that is not `to` itself. */
export async function inkSend(owner: Address, to: Address, ask: () => Promise<Hex>, tell: InkSending = {}, by: readonly Address[] = [to]): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const { hash, count } = await inkAsk(owner, ask);
  tell.onSent?.(hash, count);
  const receipt = await inkOutcome(hash, { from: owner, count, onLate: (late) => tell.onLate?.(late ? hash : null) });
  if (!gotThere(receipt, owner, by)) landed(receipt, hash, owner, to);
  return { hash, receipt };
}

/** Ink's newest block. Nobody says: worked out from this device's clock, a minute early (without a block to look from, what the
 *  wallet sent unnamed could never be found again). */
export async function inkBlock(): Promise<number> {
  for (const w of witnesses()) { const n = await w.ask("eth_blockNumber", []).catch(() => null); if (typeof n === "string") return Number(n); }
  return Math.floor(Date.now() / 1000) - timeOfBlock(0) - 60;
}
/** An address as an event carries it. */
export const inkWord = (a: string): Hex => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
/** A transaction whose hash the wallet never named: its app had taken the page's place, or the line between them broke. It is found
 *  by an event that only it leaves, in the blocks from `since` on (the first three hours). null: there is none. Throws when no node
 *  says. */
export async function inkFound(since: number, address: Address, topics: (Hex | null)[]): Promise<Hex | null> {
  let last: unknown = new Error("Ink did not answer. Try again in a moment.");
  for (const w of witnesses()) {
    try {
      const head = Number(await w.ask("eth_blockNumber", []));
      const logs = head < since ? [] : (await w.ask("eth_getLogs", [{ address, topics, fromBlock: toHex(since), toBlock: toHex(Math.min(head, since + 9_999)) }])) as { transactionHash: Hex }[];
      return logs[logs.length - 1]?.transactionHash ?? null;
    } catch (e) { last = e; } // (a node that keeps fewer blocks to one question: the next one)
  }
  throw last;
}

const keptAs = (what: string, owner: string) => `ink:${what}:${owner.toLowerCase()}`;
/** What a page is not through with yet, kept in the browser: after a reload it is known what was on its way. null: done with. */
export function inkKeep(what: string, owner: string, v: object | null): void {
  try { if (v) localStorage.setItem(keptAs(what, owner), JSON.stringify({ ...v, at: Date.now() })); else localStorage.removeItem(keptAs(what, owner)); } catch { /* no storage: the page still has it */ }
}
export function inkKept<T extends object>(what: string, owner: string, forMs: number): (T & { at: number }) | null {
  try {
    const k = JSON.parse(localStorage.getItem(keptAs(what, owner)) ?? "null") as (T & { at: number }) | null;
    return k && Date.now() - k.at < forMs ? k : null;
  } catch { return null; }
}
