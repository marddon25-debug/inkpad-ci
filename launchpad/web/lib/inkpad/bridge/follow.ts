// Following a transfer until it has arrived. One look asks what its state calls for and gives back what happened; the store
// applies it (sent.ts decides what it means). An answer that did not come is nothing that happened.
//
// A bridge's word counts only for this very transfer: its answer has to name our transaction and both chains. (LI.FI answered
// a made-up number with somebody else's transfer, 2026-12-22.) "Arrived" also needs the payment itself on the other chain.
import { concat, encodeAbiParameters, keccak256, numberToHex, padHex, toRlp } from "viem";
import { chainOf, OWN_BRIDGE, sameAddr, type Addr } from "./chains";
import { isHash, num, obj, units } from "./read";
import { settled, type Event, type Sent } from "./sent";
import { watched, type Book } from "./store";
import type { Answer } from "./net";
import type { Hex } from "./types";

export interface Log { address: string; topics: readonly string[]; data: string; logIndex?: number | null; transactionHash?: string | null; blockHash?: string | null }
export interface Receipt { ok: boolean; logs: readonly Log[]; blockHash: string }
export interface Eyes {
  now(): number;
  /** null = not there yet, or it did not read: never "failed" */
  receipt(chainId: number, hash: Hex): Promise<Receipt | null>;
  /** whether a node knows the transaction at all; null = it did not read */
  known(chainId: number, hash: Hex): Promise<boolean | null>;
  /** how many transactions this wallet has made, those that wait in a node's queue counted too */
  count(chainId: number, who: Addr): Promise<number | null>;
  height(chainId: number): Promise<bigint | null>;
  logs(chainId: number, at: Addr, from: bigint, to: bigint, topics?: readonly (Hex | null)[]): Promise<readonly Log[] | null>;
  balance(chainId: number, coin: Addr, who: Addr): Promise<bigint | null>;
  status(s: Sent): Promise<Answer>;
}

const eq = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/** What the bridge says about it, as an event; null = nothing (yet), or not about this transfer. */
export function heard(s: Sent, a: Answer): Event | null {
  const b = obj(a.body);
  if (a.status !== 200 || !s.hash) return null;
  if (s.by === "across") {
    if (!eq(b.depositTxnRef ?? b.depositTxHash, s.hash) || num(b.originChainId) !== s.from || num(b.destinationChainId) !== s.to) return null;
    const fill = b.fillTxnRef ?? b.fillTx, back = b.depositRefundTxnRef ?? b.depositRefundTxHash;
    if (b.status === "filled") return { t: "filled", fill: isHash(fill) ? fill : null, odd: b.actionsSucceeded === false };
    if (b.status === "refunded") return { t: "refunded", tx: isHash(back) ? back : null, now: 0 };
    return b.status === "expired" ? { t: "expired" } : typeof b.status === "string" ? { t: "seen" } : null;
  }
  if (s.by === "relay") {
    const ins = Array.isArray(b.inTxHashes) ? b.inTxHashes : [], outs = (Array.isArray(b.txHashes) ? b.txHashes : []).filter(isHash);
    if (ins.length && !ins.some((x) => eq(x, s.hash))) return null;
    if (b.destinationChainId !== undefined && num(b.destinationChainId) !== s.to) return null;
    if (b.status === "success") return { t: "filled", fill: outs.at(-1) ?? null, odd: false };
    if (b.status === "refund" || b.status === "refunded") return { t: "refunded", tx: outs.at(-1) ?? null, now: 0 };
    // ("failure" is not the end: it is tried again or paid back)
    return ["depositing", "pending", "submitted", "delayed", "failure"].includes(String(b.status)) ? { t: "seen" } : null;
  }
  if (s.by === "lifi") {
    const from = obj(b.sending), to = obj(b.receiving);
    if (!eq(from.txHash, s.hash) || num(from.chainId) !== s.from) return null;
    if (b.status === "DONE" && b.substatus === "REFUNDED") return { t: "refunded", tx: isHash(to.txHash) ? to.txHash : null, now: 0 };
    if (b.status === "DONE") return to.chainId !== undefined && num(to.chainId) !== s.to ? null : { t: "filled", fill: isHash(to.txHash) ? to.txHash : null, odd: b.substatus === "PARTIAL" };
    return b.status === "PENDING" || b.status === "FAILED" ? { t: "seen" } : null;
  }
  return null;
}

const DEPOSITED = "0xb3813568d9991fc951961fcb4c784893574240a28925604d09fc577c55bb7c32"; // TransactionDeposited(address,address,uint256,bytes)
/** Ink's own bridge: the transaction on Ink that pays out, known from the receipt on Ethereum before it happens (OP stack:
 *  its number is made of the block, the place in it, and what was deposited). */
export function inkSide(r: Receipt): Hex | null {
  const l = r.logs.find((x) => sameAddr(x.address, OWN_BRIDGE.portal) && x.topics[0] === DEPOSITED && Number(x.topics[3]) === 0);
  if (!l || l.logIndex === null || l.logIndex === undefined) return null;
  const word = (i: number) => l.data.slice(2 + i * 64, 2 + (i + 1) * 64), len = Number(BigInt(`0x${word(1)}`)), raw = l.data.slice(2 + 128, 2 + 128 + len * 2);
  if (raw.length !== len * 2 || len < 73) return null;
  // mint (32) value (32) gas (8) isCreation (1) data
  const bit = (from: number, n: number): Hex => `0x${raw.slice(from * 2, (from + n) * 2)}`, small = (h: Hex): Hex => { const v = BigInt(h); return v ? numberToHex(v) : "0x"; };
  const source = keccak256(concat([padHex("0x0", { size: 32 }), keccak256(concat([(l.blockHash ?? r.blockHash) as Hex, encodeAbiParameters([{ type: "uint256" }], [BigInt(l.logIndex)])]))]));
  const addr = (t: string): Hex => `0x${t.slice(-40)}`;
  const body = toRlp([source, addr(l.topics[1]), bit(72, 1) === "0x00" ? addr(l.topics[2]) : "0x", small(bit(0, 32)), small(bit(32, 32)), small(bit(64, 8)), "0x", len > 73 ? bit(73, len - 73) : "0x"]);
  return keccak256(concat(["0x7e", body]));
}

/** Is this the log our transfer left on the chain it started from? Each bridge writes something only this transfer has. */
export function isOurs(s: Sent, l: Log): boolean {
  if (!sameAddr(l.address, s.by === "across" ? chainOf(s.from)?.across?.pool : s.target)) return false;
  const data = l.data.toLowerCase(), who = s.owner.slice(2).toLowerCase();
  if (s.by === "across") {
    if (!s.mark || !l.topics[3]?.toLowerCase().endsWith(who)) return false;
    const w = (h: string) => h.padStart(64, "0");
    return data.includes(w(s.mark.slice(2, 10).toLowerCase()) + w(s.mark.slice(10, 18).toLowerCase()));
  }
  if (s.by === "own") return !!l.topics[1]?.toLowerCase().endsWith(who) && !!l.topics[2]?.toLowerCase().endsWith(s.recipient.slice(2).toLowerCase()) && units(`0x${data.slice(2, 66)}`) === BigInt(s.amount);
  return !!s.mark && data.includes(s.mark.slice(2).toLowerCase());
}

/** Blocks a public node lists at once, and how far a look goes at the most: half an hour and more on the quickest chain. (A
 *  wallet that is confirmed later than that is found by its own answer to the page.) */
const SPAN = 900n, FAR = 18_000n;
/** Looked for on the chain it leaves from, from the moment the wallet opened. `whole` = every one of those blocks was read. */
async function search(s: Sent, e: Eyes): Promise<{ hash: Hex | null; whole: boolean }> {
  if (!s.block) return { hash: null, whole: false };
  const top = await e.height(s.from), first = BigInt(s.block);
  if (top === null) return { hash: null, whole: false };
  const end = top - first > FAR ? first + FAR : top, at = s.by === "across" ? chainOf(s.from)?.across?.pool ?? s.target : s.target;
  for (let b = first; b <= end; b += SPAN) {
    const l = await e.logs(s.from, at, b, b + SPAN - 1n < end ? b + SPAN - 1n : end);
    if (!l) return { hash: null, whole: false };
    const hit = l.find((x) => isOurs(s, x));
    if (hit && isHash(hit.transactionHash)) return { hash: hit.transactionHash, whole: true };
  }
  return { hash: null, whole: true };
}

const DEPOSIT = "0x32ed1a409ef04c7b0227189c3a103dc5ac10e775a15b785dcc510201f7c25ad3"; // FundsDeposited
const FILLED = "0x44b559f101f8fbcc8a0ea43fa91a05a729a5ea6e14a7c75aa750374690137208"; // FilledRelay
/** Across writes the payment down on the chain it went to, under the deposit's own number: looked for in the last blocks. */
async function filledThere(s: Sent, here: Receipt | null, e: Eyes): Promise<Hex | null> {
  const from = here?.logs.find((l) => sameAddr(l.address, chainOf(s.from)?.across?.pool) && l.topics[0] === DEPOSIT), pool = chainOf(s.to)?.across?.pool;
  const top = from && pool ? await e.height(s.to) : null;
  if (!from || !pool || top === null) return null;
  const l = await e.logs(s.to, pool, top > SPAN ? top - SPAN : 0n, top, [FILLED, padHex(numberToHex(s.from), { size: 32 }), from.topics[2] as Hex]);
  const hash = l?.[0]?.transactionHash;
  return isHash(hash) ? hash : null;
}

const MIN = 60_000;
/** One look. What it gives back happened; an empty list means "nothing new", also when nothing could be read. */
export async function look(s: Sent, e: Eyes): Promise<Event[]> {
  const now = e.now();
  if (!s.hash) {
    if (s.at !== "unknown" && !watched(s, now)) return [];
    const n = await e.count(s.from, s.owner), ripe = now - s.askedAt > (s.from === 1 ? MIN : 15_000);
    // (a count that did not go up: this wallet has sent nothing at all since)
    const f = n !== null && s.nonce !== null && n <= s.nonce ? { hash: null, whole: true } : await search(s, e);
    if (f.hash) return [{ t: "found", hash: f.hash, now }];
    return s.at !== "unknown" ? [] : f.whole && ripe ? [{ t: "absent" }] : [{ t: "unsure" }];
  }
  if (settled(s)) return [];
  const out: Event[] = [];
  let here: Receipt | null = null;
  if (s.at === "sent" || s.by === "own") {
    here = await e.receipt(s.from, s.hash);
    if (here && s.at === "sent") { out.push({ t: "mined", hash: s.hash, ok: here.ok, now }); if (!here.ok) return out; }
    // no receipt for minutes: the wallet may have replaced it (a higher fee, or a cancel)
    if (!here && s.at === "sent" && now - (s.sentAt ?? s.askedAt) > 3 * MIN && (await e.known(s.from, s.hash)) === false) {
      const n = await e.count(s.from, s.owner);
      if (n !== null && s.nonce !== null && n > s.nonce) {
        const f = await search(s, e);
        if (f.hash && !eq(f.hash, s.hash)) return [{ t: "replaced", hash: s.hash, by: f.hash, same: true, now }];
        if (!f.hash && f.whole && now - (s.sentAt ?? s.askedAt) > 30 * MIN) return [{ t: "replaced", hash: s.hash, by: null, same: false, now }];
      }
    }
    if (!here && s.by !== "own" && now - (s.sentAt ?? s.askedAt) < 20_000) return out;
  }
  let paid = s.paid, fill = s.fill;
  if (s.by === "own") {
    const l2 = here ? inkSide(here) : null;
    if (!l2) return out;
    out.push({ t: "seen" });
    const there = await e.receipt(s.to, l2);
    if (there?.ok) out.push({ t: "filled", fill: l2, odd: false }, { t: "proven", now });
    return out;
  }
  // the second witness: the payment itself, on the chain it went to
  const there = async (tx: Hex) => { const r = await e.receipt(s.to, tx); return !!r?.ok && (s.by !== "across" || r.logs.some((l) => sameAddr(l.address, chainOf(s.to)?.across?.pool))); };
  if (paid && fill && (await there(fill))) return [...out, { t: "proven", now }];
  // (also asked again while the payment it named is not there: that one may have been replaced by another)
  const a = await e.status(s), x = heard(s, a);
  if (x) { out.push("now" in x ? { ...x, now } : x); if (x.t === "filled") { paid = true; fill = x.fill ?? fill; } else if (x.t === "refunded") return out; }
  // Across's own server does not answer: its contract on the other chain says it as well
  else if (s.by === "across" && a.status !== 200 && a.status !== 404) {
    const f = await filledThere(s, here ?? (s.at === "sent" ? null : await e.receipt(s.from, s.hash)), e);
    if (f) return [...out, { t: "filled", fill: f, odd: false }, { t: "proven", now }];
  }
  if (!paid) return out;
  if (fill) {
    if (!eq(fill, s.fill) && (await there(fill))) out.push({ t: "proven", now });
  } else if (s.before !== null) {
    const b = await e.balance(s.to, s.get, s.recipient);
    if (b !== null && b >= BigInt(s.before) + BigInt(s.least)) out.push({ t: "proven", now });
  }
  return out;
}

/** How long until the next look: close together at first, then slower. null = no more looks. */
export function pace(s: Sent, now: number): number | null {
  if (!s.hash) return s.at === "unknown" ? (s.absent ? 30_000 : 6_000) : watched(s, now) ? 60_000 : null;
  if (settled(s)) return null;
  const age = now - (s.minedAt ?? s.sentAt ?? s.askedAt);
  return age < 40_000 ? 2_000 : age < 3 * MIN ? 5_000 : age < 20 * MIN ? 15_000 : 60_000;
}

/** Timers and "is the page in view", handed in. */
export interface Beat { later(ms: number, f: () => void): () => void; visible(): boolean }
/** Looks after every transfer that is not finished, each at its own pace, while the page is in view. */
export class Follower {
  private book: Book; private eyes: Eyes; private t: Beat;
  private next = new Map<string, () => void>();
  private busy = new Set<string>();
  private on = false;
  private quiet = (): void => {};
  constructor(book: Book, eyes: Eyes, t: Beat) { this.book = book; this.eyes = eyes; this.t = t; }
  start(): void { if (this.on) return; this.on = true; this.quiet = this.book.subscribe(() => this.plan()); this.now(); }
  stop(): void { this.on = false; this.quiet(); for (const s of this.next.values()) s(); this.next.clear(); }
  /** All of them at once: the page came back, or something was just sent. */
  now(): void { if (this.on && this.t.visible()) for (const s of this.book.all()) if (pace(s, this.eyes.now()) !== null) void this.look(s.id); }
  /** One look at one of them. */
  async look(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.next.get(id)?.(); this.next.delete(id);
    const s = this.book.all().find((x) => x.id === id);
    if (!s) return;
    this.busy.add(id);
    try { for (const e of await look(s, this.eyes)) this.book.tell(id, e); } catch { /* looked at again */ } finally { this.busy.delete(id); }
    this.plan();
  }
  /** "I did not confirm it": let go only when a look made just now finds nothing on the chain. */
  async letGo(id: string): Promise<boolean> {
    for (let n = 0; this.busy.has(id) && n < 40; n++) await new Promise<void>((r) => { this.t.later(250, r); });
    await this.look(id);
    const s = this.book.tell(id, { t: "letGo", now: this.eyes.now() });
    return !s || s.at === "dropped";
  }
  private plan(): void {
    if (!this.on) return;
    for (const s of this.book.all()) {
      const ms = pace(s, this.eyes.now());
      if (ms === null || this.next.has(s.id) || this.busy.has(s.id)) continue;
      this.next.set(s.id, this.t.later(ms, () => { this.next.delete(s.id); if (this.t.visible()) void this.look(s.id); }));
    }
  }
}
