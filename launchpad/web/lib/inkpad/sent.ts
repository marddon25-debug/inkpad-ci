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
import { inkReceipt, sentSoFar } from "./swap/wait";
import { checkingSent } from "./tradeStep";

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
/** The wallet's answer was an error, and nobody can tell whether it has sent. Never told as "not sent": pressing again could pay twice. */
export class MaybeSent extends Error {
  constructor() { super("Your wallet may have sent this. Look at your balance before you press again."); this.name = "MaybeSent"; }
}
/** One of the two: what was asked for is looked for before it is asked for again. */
export const inkUnnamed = (e: unknown): boolean => ["SentAnyway", "MaybeSent"].includes((e as { name?: string } | null)?.name ?? "");

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** What the wallet has sent is counted within so long; without a line it is asked for again until AWAY_MS. */
const LOOK_MS = 3_500, AWAY_MS = 30_000;
/** Nobody signs and lands anything faster than this: a count that was here by then is the one from before. A later one may have
 *  it in already (a slow line, or a phone's page that slept while the wallet's app was in front). */
const BEFORE_MS = 400;

/** Whether what this wallet sends is counted at its own address. A smart account's is carried by somebody else. */
export async function inkCountsItself(owner: Address): Promise<boolean> {
  for (const w of witnesses()) { const code = await w.ask("eth_getCode", [owner, "latest"]).catch(() => null); if (typeof code === "string") return code === "0x"; }
  return false;
}
/** How many the wallet had sent a moment before `began`, as the chain remembers it (a block a second). One that had only just
 *  landed may be missing. null: no node says. */
async function sentBefore(owner: Address, began: number): Promise<number | null> {
  for (const w of witnesses()) {
    const head = await w.ask("eth_blockNumber", []).catch(() => null);
    if (typeof head !== "string") continue;
    const then = Math.max(0, Number(head) - Math.ceil((Date.now() - began) / 1000) - 1);
    const n = await w.ask("eth_getTransactionCount", [owner, toHex(then)]).catch(() => null);
    if (typeof n === "string") return Number(n);
  }
  return null;
}
/** Whether the wallet, asked at `began`, has sent something although its answer was an error. "No" only where its count, read for a
 *  few seconds after that answer, is what it was before. `quick`: that one, where it came at once. null: it cannot be told. */
async function sentAfterAll(owner: Address, began: number, quick: number | null): Promise<boolean | null> {
  let was = quick;
  for (const from = Date.now(); Date.now() - from < AWAY_MS; await wait(800)) {
    const at = Date.now() - from;
    was ??= await sentBefore(owner, began);
    const n = was === null ? null : await sentSoFar(owner);
    if (n === null || was === null) continue;
    if (n > was) return quick === null ? null : true;
    if (n === was && at >= LOOK_MS) return (await inkCountsItself(owner)) ? false : null;
  }
  return null;
}

/** Asks the wallet to send something. An answer that is an error and no refusal is looked into: a phone's wallet app whose line
 *  to the page broke has often sent it all the same. `count` is for inkOutcome. */
export async function inkAsk(owner: Address, ask: () => Promise<Hex>): Promise<{ hash: Hex; count: number | null }> {
  const began = Date.now(), count = sentSoFar(owner); // (on its way while the wallet opens)
  const quick = Promise.race([count.then((n) => (Date.now() - began < BEFORE_MS ? n : null)), wait(BEFORE_MS).then(() => null)]);
  try { const hash = await ask(); return { hash, count: await count }; }
  catch (e) {
    if (inkRefused(e)) throw e;
    const checked = checkingSent(), sent = await sentAfterAll(owner, began, await quick);
    if (sent !== null) checked(sent);
    throw sent === false ? e : sent ? new SentAnyway() : new MaybeSent();
  }
}

/** Looks for something that was sent without a name. `look`: null where it is not there, and it throws where no node says. For
 *  `forMs`, and without a line until Ink answers again, half a minute at the most. null: it is not there. */
export async function inkLookFor<T>(look: () => Promise<T | null>, forMs = 6_000): Promise<T | null> {
  for (const began = Date.now(); ; await wait(800)) {
    const at = Date.now() - began;
    try {
      const found = await look();
      if (found !== null || at >= forMs) return found;
    } catch (e) { if (at >= AWAY_MS) throw e; }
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
/** Transactions whose hash the wallet never named: its app had taken the page's place, or the line between them broke. They are found
 *  by an event that only they leave, in the blocks from `since` on (the first three hours), the newest first. Throws when no node
 *  says. */
export async function inkFoundAll(since: number, address: Address, topics: (Hex | null)[]): Promise<Hex[]> {
  let last: unknown = new Error("Ink did not answer. Try again in a moment.");
  for (const w of witnesses()) {
    try {
      const head = Number(await w.ask("eth_blockNumber", []));
      const logs = head < since ? [] : (await w.ask("eth_getLogs", [{ address, topics, fromBlock: toHex(since), toBlock: toHex(Math.min(head, since + 9_999)) }])) as { transactionHash: Hex }[];
      return [...new Set(logs.map((l) => l.transactionHash).reverse())];
    } catch (e) { last = e; } // (a node that keeps fewer blocks to one question: the next one)
  }
  throw last;
}
/** The newest of them. null: there is none. */
export const inkFound = async (...a: Parameters<typeof inkFoundAll>): Promise<Hex | null> => (await inkFoundAll(...a))[0] ?? null;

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
