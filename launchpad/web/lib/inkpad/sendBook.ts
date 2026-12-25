"use client";
// The lists of wallets this browser has asked a wallet to pay (the Multisender's, and the shares of a launch), and what became of
// them. A list is kept from the press on until everybody on it is paid, or for a week. Who is paid is read off Ink itself: the airdrop
// contract leaves an event at the end of each send, so it does not matter which tab asked for it, whether the wallet ever named it, or
// which page is open by then. A request the wallet never answered may still stand open there: it is remembered until it is found, or for
// a day. Every change here is made to the list as it is kept at that moment, never written whole from a page's memory: another
// tab may have been at it since. Tested in scripts/inkpad-sendbook.test.mjs.
import { formatUnits, type Address, type Hex } from "viem";
import { inkAirdropParse, type InkAirdropRow } from "./airdrop";
import { PAD_TOPIC } from "./padBook";
import { INK_FAR, INK_GIVE_UP_MS, inkKeep, inkKept, inkKeptAs, inkLogs, INK_WEEK_MS, inkWord, type InkRead } from "./sent";

/** Some lines of a list that the wallet was asked to pay in one transaction. */
export interface InkAsked {
  /** its name in this browser, and when the wallet was asked */
  key: string; at: number;
  /** null: the wallet has not named it. `count`: how many transactions the wallet had sent before it */
  hash: Hex | null; count: number | null;
  /** Ink's newest block before the wallet was asked, or the last one it was looked for in: it is looked for from there on */
  since: number | null;
  /** exactly what it pays: "0xwallet amount", a line for each */
  lines: string; wallets: number; total: string;
  /** somebody on it has been paid by another transaction since: confirmed as well, this one would pay him a second time */
  twice?: boolean;
}
export interface InkSendKept {
  /** its name: when its send was pressed first. `at`: when it was last written to */
  id: number; at: number;
  token: string; symbol: string; decimals: number;
  /** the lines still to be sent (with those on their way: whether they are paid is not known yet), and the amount of those that name none */
  text: string; each: string;
  /** Ink's newest block when it was pressed, or the last one it was looked through for: whatever of it was paid after that and is still
   *  on it is found by looking from there */
  from: number | null;
  /** the part on its way */
  sent?: InkAsked;
  /** asked for before that one, and never answered */
  open?: InkAsked[];
  /** what landed when no page was left to say so: the next one does, or a person sends the list a second time */
  done?: { hashes: (Hex | null)[]; wallets: number; total: string };
}

const WHAT = "multisend", DAY = 24 * 3_600_000;
const low = (a: string) => a.toLowerCase();
const whole = (k: Partial<InkSendKept> | null): k is InkSendKept => !!k && typeof k.id === "number" && typeof k.text === "string" && typeof k.each === "string" && /^0x[0-9a-fA-F]{40}$/.test(k.token ?? "") && Number.isInteger(k.decimals);

/** Whether a request is so old that nobody waits for it any more. (What it paid is found by the list itself all the same.) */
const old = (q: InkAsked | undefined): boolean => !!q && Date.now() - q.at >= DAY;
/** The lists this browser is not through with, the newest last. */
export const inkKeptSends = (owner: string): InkSendKept[] => (inkKept<{ all?: InkSendKept[] }>(WHAT, owner, INK_WEEK_MS)?.all ?? []).filter((k) => whole(k) && Date.now() - k.at < INK_WEEK_MS)
  .map((k) => (old(k.sent) || k.open?.some(old) ? { ...k, sent: old(k.sent) ? undefined : k.sent, open: k.open?.filter((q) => !old(q)) } : k));
/** The one a page that is opened now goes on with: what is on its way comes first. (One without a line is only remembered for a request
 *  that may still stand open.) */
export const inkKeptSend = (owner: string): InkSendKept | null => { const all = inkKeptSends(owner).filter((k) => k.text || k.sent || k.done).reverse(); return all.find((k) => k.sent) ?? all[0] ?? null; };
/** What the wallet was asked for of a list, the oldest first. */
export const inkAskedOf = (k: InkSendKept): InkAsked[] => [...(k.open ?? []), ...(k.sent ? [k.sent] : [])];
/** It has a name, and it is not too old to be waited for. */
export const inkNamed = (q: InkAsked | undefined): q is InkAsked & { hash: Hex } => !!q?.hash && Date.now() - q.at < INK_GIVE_UP_MS;

function change(owner: string, f: (all: InkSendKept[]) => InkSendKept[]): void {
  const all = f(inkKeptSends(owner)).filter((k) => k.text.trim() || k.sent || k.open?.length || k.done);
  inkKeep(WHAT, owner, all.length ? { all } : null);
}
const list = (owner: string, id: number, f: (k: InkSendKept) => InkSendKept) => change(owner, (all) => all.map((k) => (k.id === id ? { ...f(k), at: Date.now() } : k)));
const request = (owner: string, key: string, f: (q: InkAsked) => InkAsked | undefined) =>
  change(owner, (all) => all.map((k) => (inkAskedOf(k).some((q) => q.key === key) ? { ...k, at: Date.now(), sent: k.sent?.key === key ? f(k.sent) : k.sent, open: k.open?.flatMap((q) => (q.key === key ? f(q) ?? [] : q)) } : k)));

/** A list is about to be sent: kept, with what the wallet was asked for of it before. */
export function inkKeepList(owner: string, k: Omit<InkSendKept, "at" | "sent" | "open" | "done">): void {
  change(owner, (all) => [...all.filter((x) => x.id !== k.id), { ...all.find((x) => x.id === k.id), ...k, at: Date.now(), done: undefined }]);
}
/** Nobody wants the rest of it sent any more. (A request that is still open is remembered.) */
export const inkDropList = (owner: string, id: number): void => list(owner, id, (k) => ({ ...k, text: "" }));
/** A page has said what landed. */
export const inkToldDone = (owner: string, id: number): void => list(owner, id, (k) => ({ ...k, done: undefined }));

const add = (rows: readonly InkAirdropRow[]) => rows.reduce((s, r) => s + r.amount, 0n);
/** One line, however it was written. */
export const inkLine = (r: { wallet: string; amount: bigint }): string => `${low(r.wallet)}:${r.amount}`;
/** The lines of a list as amounts (none while something on it is wrong). */
export const inkRowsOf = (k: Pick<InkSendKept, "text" | "each" | "decimals">): readonly InkAirdropRow[] => inkAirdropParse(k.text, k.decimals, k.each).rows;
export const inkAskedRows = (q: Pick<InkAsked, "lines">, decimals: number): readonly InkAirdropRow[] => inkRowsOf({ text: q.lines, each: "", decimals });
export const inkLinesOf = (rows: readonly { wallet: string; amount: bigint }[], decimals: number): string => rows.map((r) => `${r.wallet} ${formatUnits(r.amount, decimals)}`).join("\n");
/** A list without the lines that are paid. */
export function inkUnpaid(k: Pick<InkSendKept, "text" | "each" | "decimals">, paid: ReadonlySet<string>): string {
  const off = new Set(inkRowsOf(k).filter((r) => paid.has(inkLine(r))).map((r) => r.line));
  return off.size ? k.text.split(/\r?\n/).filter((x, i) => x.trim() && !off.has(i + 1)).join("\n") : k.text;
}

let asks = 0;
/** The wallet is asked for these lines of it. One that was asked for before and never named may still stand open in the wallet. */
export function inkAskFor(owner: string, id: number, rows: readonly InkAirdropRow[], decimals: number, since: number | null): InkAsked {
  const q: InkAsked = { key: `${Date.now()}.${++asks}.${Math.random().toString(36).slice(2, 8)}`, at: Date.now(), hash: null, count: null, since, lines: inkLinesOf(rows, decimals), wallets: rows.length, total: String(add(rows)) };
  list(owner, id, (k) => ({ ...k, sent: q, open: inkAskedOf(k) }));
  return q;
}
export const inkHasName = (owner: string, key: string, hash: Hex, count: number | null): void => request(owner, key, (q) => ({ ...q, hash, count }));
/** It was refused or turned back: it is not sent, and never will be. */
export const inkNotSent = (owner: string, key: string): void => request(owner, key, () => undefined);

/** What turned out to be paid. */
export interface InkPaid {
  hashes: (Hex | null)[]; wallets: number; total: bigint;
  /** its lines (inkLine), and the kept lists they were on */
  lines: ReadonlySet<string>; ids: ReadonlySet<number>;
}
/** These lines are paid: off the lists `ids`; the requests `keys` are through, and one that would pay any of them again is marked. */
function off(owner: string, token: string, lines: ReadonlySet<string>, ids: ReadonlySet<number>, keys: ReadonlySet<string>, more?: (k: InkSendKept) => InkSendKept): void {
  change(owner, (all) => all.map((k) => {
    if (low(k.token) !== low(token)) return k;
    const left = inkAskedOf(k).filter((q) => !keys.has(q.key)).map((q) => (inkAskedRows(q, k.decimals).some((r) => lines.has(inkLine(r))) ? { ...q, twice: true } : q));
    const sent = left.find((q) => q.key === k.sent?.key && !q.twice), now = { ...k, text: ids.has(k.id) ? inkUnpaid(k, lines) : k.text, sent, open: left.filter((q) => q !== sent) };
    return ids.has(k.id) ? { ...(more ? more(now) : { ...now, done: undefined }), at: Date.now() } : now;
  }));
}
/** Nobody was there to say it: the next page does. */
const toTell = (k: InkSendKept, p: Pick<InkPaid, "hashes" | "wallets" | "total">): InkSendKept => ({ ...k, done: { hashes: [...(k.done?.hashes ?? []), ...p.hashes], wallets: (k.done?.wallets ?? 0) + p.wallets, total: String(BigInt(k.done?.total ?? 0) + p.total) } });
/** A request of the list `k` has landed. `left`: no page is there to say so. (Somebody else may have found it first, and has taken it
 *  off: then nothing is changed.) */
export function inkLanded(owner: string, k: Pick<InkSendKept, "id" | "token" | "decimals">, q: InkAsked, hash: Hex | null, left = false): InkPaid {
  const p: InkPaid = { hashes: [hash], wallets: q.wallets, total: BigInt(q.total), lines: new Set(inkAskedRows(q, k.decimals).map(inkLine)), ids: new Set([k.id]) };
  if (inkKeptSends(owner).some((x) => inkAskedOf(x).some((y) => y.key === q.key))) off(owner, k.token, p.lines, p.ids, new Set([q.key]), left ? (x) => toTell(x, p) : undefined);
  return p;
}

/** PadAirdrop: Sent(token, from, wallets, total), after the transfers of each send. */
export const INK_SENT_TOPIC = "0x34355b4c5dff25f21b90975d65f648edf2c50bea228323bb74333bfe5f015f3c";
export interface InkSender { owner: Address; air: Address; token: Address }
export interface InkSendSeen { hash: Hex; block: number; wallets: number; total: bigint; /** who got something in it */ to: ReadonlySet<string> }
/** Every send of this token by this wallet from block `since` on, the oldest first. Throws when no node says. */
export async function inkSendsSince(l: InkSender, since: number, o: { read?: InkRead; least?: number } = {}): Promise<InkSendSeen[]> {
  const token = inkWord(l.token), owner = inkWord(l.owner), seen: InkSendSeen[] = [];
  let hash = "", to = new Set<string>();
  for (const x of await inkLogs(since, [l.air, l.token], [[INK_SENT_TOPIC, PAD_TOPIC.transfer], [token, owner]], o)) {
    if (x.transactionHash !== hash) { hash = x.transactionHash; to = new Set(); }
    const [what, a, b = ""] = x.topics.map(low);
    if (what === PAD_TOPIC.transfer && low(x.address) === low(l.token) && a === owner) to.add(`0x${b.slice(26)}`);
    else if (what === INK_SENT_TOPIC && low(x.address) === low(l.air) && a === token && b === owner) {
      seen.push({ hash: x.transactionHash, block: Number(x.blockNumber), wallets: Number(BigInt(x.data.slice(0, 66))), total: BigInt(`0x${x.data.slice(66, 130)}`), to });
      to = new Set(); // (a smart account may send twice in one transaction)
    }
  }
  return seen;
}
/** The lines of a list that a send has paid: everybody it paid is on the list, and what the list has for them is what it sent. (By what
 *  was sent, not by what arrived: a token may keep a tax of each transfer.) */
export function inkPaidBy(rows: readonly InkAirdropRow[], s: InkSendSeen): readonly InkAirdropRow[] {
  const on = rows.filter((r) => s.to.has(low(r.wallet)));
  return on.length > 0 && on.length === s.wallets && add(on) === s.total ? on : [];
}

/** A list that was looked through up to that block: the next look begins there. (One that cannot be read was not looked through.) */
export function inkFrom(k: InkSendKept, to: number): InkSendKept {
  const far = (n: number | null) => n !== null && to - n > INK_FAR, late = (q: InkAsked) => (far(q.since) && !q.twice ? { ...q, since: to } : q);
  const from = far(k.from) && inkRowsOf(k).length ? to : k.from;
  return from === k.from && inkAskedOf(k).every((q) => late(q) === q) ? k : { ...k, from, sent: k.sent && late(k.sent), open: k.open?.map(late) };
}
/** Looks on Ink whether something of this token's lists has been paid: of those that are kept, and of `mine`, the list a page holds as it
 *  was when the page got it. What is found is taken off what is kept. null: nothing new. Throws when no node says. `left`: no page is
 *  there any more to say it. `read`: how far it has looked stands there afterwards (for `mine`, see inkFrom). */
export async function inkCompare(l: InkSender, mine: InkSendKept | null = null, { left, read = { since: Infinity, to: 0, logs: [] }, ...o }: { read?: InkRead; least?: number; left?: () => boolean } = {}): Promise<InkPaid | null> {
  const wants: { id: number; key: string; hash: Hex | null; since: number; rows: readonly InkAirdropRow[] }[] = [];
  for (const k of [...inkKeptSends(l.owner), ...(mine ? [mine] : [])]) {
    if (low(k.token) !== low(l.token)) continue;
    const want = (key: string, hash: Hex | null, since: number | null, rows: readonly InkAirdropRow[]) => { if (since !== null && rows.length) wants.push({ id: k.id, key, hash, since, rows }); };
    want("", null, k.from, inkRowsOf(k));
    for (const q of inkAskedOf(k)) if (!q.twice) want(q.key, q.hash, q.since, inkAskedRows(q, k.decimals));
  }
  if (!wants.length) return null;
  const lines = new Set<string>(), ids = new Set<number>(), keys = new Set<string>(), hashes: Hex[] = [];
  let wallets = 0, total = 0n;
  for (const s of await inkSendsSince(l, Math.min(...wants.map((w) => w.since)), { ...o, read })) {
    const by = wants.filter((w) => s.block >= w.since && !keys.has(w.key) && inkPaidBy(w.rows, s).length > 0);
    if (!by.length) continue;
    // (of two requests that are alike it was one: the other may still stand open)
    const was = by.find((w) => w.hash === s.hash) ?? by.find((w) => w.key && w.rows.length === s.wallets);
    if (was) keys.add(was.key);
    for (const w of by) { ids.add(w.id); for (const r of inkPaidBy(w.rows, s)) lines.add(inkLine(r)); }
    hashes.push(s.hash); wallets += s.wallets; total += s.total;
  }
  // (what was asked for, or typed, while this looked has a later block of its own)
  const seen = (k: InkSendKept) => (low(k.token) === low(l.token) ? inkFrom(k, read.to) : k);
  if (inkKeptSends(l.owner).some((k) => seen(k) !== k)) change(l.owner, (all) => all.map(seen));
  if (!hashes.length) return null;
  const p: InkPaid = { hashes, wallets, total, lines, ids }, one = [...ids][0];
  off(l.owner, l.token, lines, ids, keys, left?.() ? (k) => (k.id === one ? toTell(k, p) : k) : undefined);
  return p;
}
/** Whether two requests pay somebody the same: both confirmed, he has it twice. */
export const inkAlike = (a: InkAsked, b: InkAsked, decimals: number): boolean => { const on = new Set(inkAskedRows(a, decimals).map(inkLine)); return inkAskedRows(b, decimals).some((r) => on.has(inkLine(r))); };
/** The same list once this is paid, for a page that holds it. */
export const inkAfter = (k: InkSendKept, paid: InkPaid): InkSendKept => ({ ...k, text: inkUnpaid(k, paid.lines), sent: undefined, open: inkAskedOf(k).filter((q) => !inkAskedRows(q, k.decimals).some((r) => paid.lines.has(inkLine(r)))) });

/** Told when another tab has written to this wallet's lists. */
export function inkOnKept(owner: string, f: () => void): () => void {
  const hear = (e: StorageEvent) => { if (e.key === null || e.key === inkKeptAs(WHAT, owner)) f(); };
  window.addEventListener("storage", hear);
  return () => window.removeEventListener("storage", hear);
}
