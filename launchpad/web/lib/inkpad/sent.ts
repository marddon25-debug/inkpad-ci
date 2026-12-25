"use client";
// For everything the connected wallet sends where a second press would pay a second time: a launch, a multisend, the bundle's
// funding, payouts. A transaction that has a hash is asked after as long as it takes: after a while without an answer the page
// says "Sent, Ink has not confirmed it yet" with the link, keeps its button shut, and goes on asking. Only a receipt opens it
// again, or another transaction that went in its place. Tested in scripts/inkpad-launchfix.test.mjs.
import { toHex, zeroHash, type Address, type Hex, type TransactionReceipt } from "viem";
import { inkHas } from "./bundleChain";
import { timeOfBlock } from "./nodes";
import { firstNode, witnesses } from "./swap/ask";
import { carriedFor, isNotSeenYet, landed, NotSeenYet } from "./swap/receipt";
import { inkReceipt, sentSoFar } from "./swap/wait";
import { checkingSent } from "./tradeStep";

/** So long without an answer is unusual on a chain with a block a second. A smart account's is looked for by its sign as often as LAP_MS. */
export const LATE_MS = 15_000, LAP_MS = 4_000;
/** The look for what was asked for ends after so long, and the page says that it is late no later than this after it began: a node
 *  that tells of the one and holds back the receipt would keep both for good. */
const LOOK_FOR_MS = 8_000, SAY_MS = 2_000;
/** A wallet may have named a hash that Ink will never see: after so long nobody waits for it any more, and it is looked for like one
 *  without a name. */
export const INK_GIVE_UP_MS = 600_000;
export const INK_LATE = "Sent, Ink has not confirmed it yet.";

/** The receipt, whatever it says (read `status`). `onLate`: told true when it is late, and false when a late one is known.
 *  `from` and `count`: the wallet and how many transactions it had sent before, which tell one that was replaced from one that
 *  is slow (read too late, that number has this one in it already and tells nothing: a phone's page sleeps while its wallet is in
 *  front). `sign`: whether what was asked for shows on the chain. Once it does and no node knows the hash, this ends as for one that
 *  landed under another one: sped up in the wallet, or named by an id of the app's own that no node will ever know (a Safe does). */
export async function inkOutcome(hash: Hex, o: { onLate?: (late: boolean) => void; from?: Address; count?: number | null; sign?: () => Promise<boolean> } = {}): Promise<TransactionReceipt> {
  let late = false, account: boolean | null = null;
  const say = () => { if (!late) { late = true; o.onLate?.(true); } };
  try {
    for (;;) {
      try { return await inkReceipt(hash, { ...(!late ? { giveUpMs: LATE_MS } : account ? { giveUpMs: LAP_MS } : {}), ...(o.from && typeof o.count === "number" ? { from: o.from, nonce: o.count } : {}) }); }
      catch (e) {
        if (!isNotSeenYet(e)) throw e;
        // (its number is taken and no node has it: another one went in its place. One of them still has it: the number was read too early)
        if (e.replaced && !(await inkHas(hash, firstNode()))) throw e;
        const slow = setTimeout(say, SAY_MS);
        try {
          account ??= o.from && o.sign ? !(await inkCountsItself(o.from)) : false;
          if (o.sign && (await Promise.race([o.sign().catch(() => false), wait(LOOK_FOR_MS).then(() => false)])) && !(await inkHas(hash, firstNode()))) throw new NotSeenYet(hash, true);
        } finally { clearTimeout(slow); }
        say();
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
  /** whether what was asked for shows on the chain (inkOutcome) */
  sign?: () => Promise<boolean>;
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
  const receipt = await inkOutcome(hash, { from: owner, count, sign: tell.sign, onLate: (late) => tell.onLate?.(late ? hash : null) });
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
/** An event as a node lists it. */
export interface InkLog { address: string; topics: readonly Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex }
/** What a question has read already, for the next one like it: the events from block `since` up to `to`. */
export interface InkRead { since: number; to: number; logs: InkLog[] }
/** So many blocks to a question (what Ink's nodes take), and so far behind the newest one nothing changes any more. */
const SPAN = 9_000, SETTLED = 60;
/** What was not seen to its end is remembered for so long at the most. A week takes seventy questions to look through, and that is done
 *  once: what begins further back than INK_FAR blocks goes on, the next time, from where the last look ended. */
export const INK_WEEK_MS = 7 * 24 * 3_600_000, INK_FAR = 1_000;
/** The events from block `since` until now, however long that is, in the order they came. `read`: kept by who asks again and again.
 *  `least`: a block that the node must have for its answer to count. Throws when no node says. */
export async function inkLogs(since: number, address: Address | readonly Address[], topics: readonly (Hex | readonly Hex[] | null)[], { read = { since, to: since - 1, logs: [] }, least = 0 }: { read?: InkRead; least?: number } = {}): Promise<InkLog[]> {
  if (since < read.since) Object.assign(read, { since, to: since - 1, logs: [] });
  let last: unknown = new Error("Ink did not answer. Try again in a moment.");
  for (const w of witnesses()) {
    try {
      const head = Number(await w.ask("eth_blockNumber", []));
      if (head < least) continue;
      const found = [...read.logs];
      for (let from = read.to + 1; from <= head; from += SPAN) {
        const to = Math.min(head, from + SPAN - 1);
        found.push(...((await w.ask("eth_getLogs", [{ address, topics, fromBlock: toHex(from), toBlock: toHex(to) }])) as InkLog[]));
        const sure = Math.min(to, head - SETTLED);
        if (sure > read.to) { read.logs = found.filter((l) => Number(l.blockNumber) <= sure); read.to = sure; }
      }
      return found;
    } catch (e) { last = e; } // (a node that keeps fewer blocks to one question: the next one)
  }
  throw last;
}
/** Transactions whose hash the wallet never named: its app had taken the page's place, or the line between them broke. They are found
 *  by an event that only they leave, in the blocks from `since` on, the newest first. Throws when no node says (`least`: none that has
 *  this block). */
export const inkFoundAll = async (since: number, address: Address, topics: (Hex | null)[], read?: InkRead, least = 0): Promise<Hex[]> => [...new Set((await inkLogs(since, address, topics, { read, least })).map((l) => l.transactionHash).reverse())];

/** The name under which it is kept. */
export const inkKeptAs = (what: string, owner: string) => `ink:${what}:${owner.toLowerCase()}`;
/** (a browser that keeps nothing: as long as the page is open) */
const here = new Map<string, string>();
/** What a page is not through with yet, kept in the browser: after a reload it is known what was on its way. null: done with. */
export function inkKeep(what: string, owner: string, v: object | null): void {
  const as = inkKeptAs(what, owner), text = v && JSON.stringify({ ...v, at: Date.now() });
  here.delete(as);
  try { if (text) localStorage.setItem(as, text); else localStorage.removeItem(as); } catch { if (text) here.set(as, text); }
}
export function inkKept<T extends object>(what: string, owner: string, forMs: number): (T & { at: number }) | null {
  const as = inkKeptAs(what, owner);
  let text = here.get(as) ?? null;
  try { text ??= localStorage.getItem(as); } catch { /* no storage */ }
  try {
    const k = JSON.parse(text ?? "null") as (T & { at: number }) | null;
    return k && Date.now() - k.at < forMs ? k : null;
  } catch { return null; }
}

/** One page of this browser at a time: runs `job` unless another tab runs one of that name (false: it does, and nothing was run).
 *  It is free again when the job is done, or when `left` says that its page is gone: a wallet may never answer. */
export function inkAlone(name: string, left: Promise<unknown>, job: () => Promise<void>): Promise<boolean> {
  return new Promise((yes, no) => {
    let begun = false;
    const run = (): Promise<void> => { begun = true; const all = job(); all.then(() => yes(true), no); return all.catch(() => {}); };
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks) { void run(); return; }
    locks.request(name, { ifAvailable: true }, (free) => (free ? Promise.race([run(), left]) : yes(false))).catch(() => { if (!begun) void run(); }); // (a page that may not lock: as in a browser without locks)
  });
}
