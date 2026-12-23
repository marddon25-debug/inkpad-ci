// Following a transfer until it has arrived. One look asks what its state calls for and gives back what happened; the store
// applies it (sent.ts decides what it means). An answer that did not come is nothing that happened.
//
// A bridge's word counts only for this very transfer: its answer has to name our transaction and both chains. (LI.FI answered
// a made-up number with somebody else's transfer, 2026-12-22.) "Arrived" also needs the payment itself on the other chain.
import { concat, encodeAbiParameters, keccak256, numberToHex, padHex, toRlp } from "viem";
import { chainOf, isNative, OWN_BRIDGE, sameAddr, type Addr } from "./chains";
import { isAddr, isHash, num, obj, units } from "./read";
import { settled, type Event, type Landed, type Sent } from "./sent";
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
  /** how many blocks the nodes of this network list at once, as far as it is known */
  takes?(chainId: number): bigint | undefined;
  balance(chainId: number, coin: Addr, who: Addr): Promise<bigint | null>;
  /** whom a transaction itself pays, and how much of the chain's own coin */
  paid?(chainId: number, hash: Hex): Promise<{ to: string | null; value: bigint } | null>;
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
    const coin = obj(to.token).address, came = units(to.amount);
    if (b.status === "DONE") return to.chainId !== undefined && num(to.chainId) !== s.to ? null : { t: "filled", fill: isHash(to.txHash) ? to.txHash : null, odd: b.substatus === "PARTIAL", came: came && isAddr(coin) ? { chain: s.to, coin, units: String(came) } : null };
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

const DEPOSIT = "0x32ed1a409ef04c7b0227189c3a103dc5ac10e775a15b785dcc510201f7c25ad3"; // Across: FundsDeposited
const STARTED = "0x2849b43074093a05396b6f2a937dee8565b15a48a7b3d4bffb732a5017380af5"; // Ink's own: ETHBridgeInitiated
const HANDED = "0xcba69f43792f9f399347222505213b55af8e0b0b54b893085c2e27ecbe1644f1"; // LI.FI: LiFiTransferStarted
const tail = (x: string): string => x.slice(2).toLowerCase();
const word = (x: string): Hex => padHex(x.toLowerCase() as Hex, { size: 32 });
/** The contract that writes the transfer down on the chain it leaves from. */
const boxOf = (s: Sent): Addr => (s.by === "across" ? chainOf(s.from)?.across?.pool ?? s.target : s.target);

/** Is this the log our transfer left on the chain it started from? */
export function isOurs(s: Sent, l: Log): boolean {
  if (!sameAddr(l.address, boxOf(s))) return false;
  const data = l.data.toLowerCase(), who = tail(s.owner), at = (i: number) => data.slice(2 + i * 64, 2 + (i + 1) * 64), sum = (i: number) => units(`0x${at(i)}`);
  if (s.by === "across") {
    // (its two times are the same for everybody who asked within some minutes: target, amounts and recipient have to fit too)
    if (!s.mark || l.topics[0] !== DEPOSIT || num(l.topics[1]) !== s.to || !l.topics[3]?.toLowerCase().endsWith(who)) return false;
    if (at(4) + at(5) !== tail(word(s.mark.slice(0, 10))) + tail(word(`0x${s.mark.slice(10, 18)}`))) return false;
    // (a coin that was changed first goes in as another one, and a little more than was promised may come of it)
    const same = sameAddr(`0x${at(0).slice(24)}`, isNative(s.coin) ? chainOf(s.from)?.wrapped : s.coin), due = sum(3);
    if ((same && sum(2) !== BigInt(s.amount)) || due === null || due < BigInt(s.least) || due * 10n > BigInt(s.out) * 11n) return false;
    return at(7).endsWith(tail(s.recipient)) || data.slice(2 + 9 * 64).includes(tail(s.recipient));
  }
  if (s.by === "own") return l.topics[0] === STARTED && !!l.topics[1]?.toLowerCase().endsWith(who) && !!l.topics[2]?.toLowerCase().endsWith(tail(s.recipient)) && sum(0) === BigInt(s.amount);
  return !!s.mark && data.includes(tail(s.mark));
}
/** The transaction among these logs that holds this transfer. Never one that is another transfer's already (two that are the
 *  same in everything can stand in one transaction: then it holds two such logs). */
function pick(s: Sent, l: readonly Log[], all: readonly Sent[]): Hex | null {
  const fit = l.filter((x) => isOurs(s, x));
  for (const { transactionHash: hash } of fit) {
    if (!isHash(hash)) continue;
    const taken = all.filter((o) => o.id !== s.id && eq(o.hash, hash) && fit.some((x) => eq(x.transactionHash, hash) && isOurs(o, x))).length;
    if (fit.filter((x) => eq(x.transactionHash, hash)).length > taken) return hash;
  }
  return null;
}

/** Up to which block each transfer was looked for already, so that no look begins from the start again. */
export type Read = Map<string, bigint>;
/** Blocks asked for at once: many where the contract lets us ask for the sender's own logs, few where everybody's come along. */
const SPAN = 900n, spanOf = (s: Sent): bigint => (s.by === "across" || s.by === "own" ? SPAN * 10n : SPAN);
/** Questions one look asks at the most. The next one goes on from there. */
const MOST = 20;
/** Looked for on the chain it leaves from, from the moment the wallet opened. `whole` = every block since then was read. */
async function search(s: Sent, e: Eyes, all: readonly Sent[], read: Read): Promise<{ hash: Hex | null; whole: boolean }> {
  const top = s.block ? await e.height(s.from) : null, topics: readonly (Hex | null)[] | undefined =
    s.by === "across" ? [DEPOSIT, word(numberToHex(s.to)), null, word(s.owner)] : s.by === "own" ? [STARTED, word(s.owner), word(s.recipient)] : s.by === "lifi" ? [HANDED] : undefined;
  if (!s.block || top === null) return { hash: null, whole: false };
  if (top < BigInt(s.block)) return { hash: null, whole: false }; // (a node that is behind the press: nothing to read there yet)
  // (the last blocks are read once more each time: a node may be a little behind, or a block may be replaced)
  const safe = top - (s.from === 1 ? 100n : SPAN);
  let b = read.get(s.id) ?? BigInt(s.block);
  for (let n = 0; b <= top; n++) {
    if (n === MOST) return { hash: null, whole: false };
    const most = e.takes?.(s.from) ?? SPAN * 10n, size = most < spanOf(s) ? most : spanOf(s), to = b + size - 1n < top ? b + size - 1n : top;
    const l = await e.logs(s.from, boxOf(s), b, to, topics);
    if (!l && (e.takes?.(s.from) ?? size) < size) continue; // (the node takes fewer at once than we thought)
    if (!l) return { hash: null, whole: false };
    const hash = pick(s, l, all);
    if (hash) return { hash, whole: true };
    b = to + 1n;
    if (b <= safe) read.set(s.id, b);
  }
  return { hash: null, whole: true };
}

const FILLED = "0x44b559f101f8fbcc8a0ea43fa91a05a729a5ea6e14a7c75aa750374690137208"; // FilledRelay
/** Across writes the payment down on the chain it went to, under the deposit's own number: looked for in the last blocks. */
async function filledThere(s: Sent, here: Receipt | null, e: Eyes): Promise<Hex | null> {
  const made = here?.logs.filter((l) => sameAddr(l.address, boxOf(s)) && l.topics[0] === DEPOSIT) ?? [], pool = chainOf(s.to)?.across?.pool;
  const from = made.find((l) => isOurs(s, l)) ?? (made.length === 1 ? made[0] : undefined);
  const top = from && pool ? await e.height(s.to) : null;
  if (!from || !pool || top === null) return null;
  const l = await e.logs(s.to, pool, top > SPAN ? top - SPAN : 0n, top, [FILLED, padHex(numberToHex(s.from), { size: 32 }), from.topics[2] as Hex]);
  const hash = l?.[0]?.transactionHash;
  return isHash(hash) ? hash : null;
}

const MOVED = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"; // Transfer
/** What a receipt says that somebody was given, coin by coin. */
const given = (r: Receipt, who: Addr): { coin: Addr; units: bigint | null }[] =>
  r.logs.flatMap((l) => (l.topics[0] === MOVED && l.topics[2]?.toLowerCase().endsWith(tail(who)) && isAddr(l.address) ? [{ coin: l.address, units: units(l.data) }] : []));
/** What a payment handed to the recipient, where it can be told for sure: Across writes it down for each transfer; with the
 *  others it is the one log of the coin, or the transaction's own value. */
function cameOf(s: Sent, r: Receipt, own: { to: string | null; value: bigint } | null): Landed | null {
  const say = (coin: Addr, n: bigint | null): Landed | null => (n ? { chain: s.to, coin, units: String(n) } : null);
  if (own) return own.to && sameAddr(own.to, s.recipient) ? say(s.get, own.value) : null;
  const c = chainOf(s.to), got = given(r, s.recipient), mine = got.filter((x) => sameAddr(x.coin, s.get)), at = (l: Log, i: number) => l.data.slice(2 + i * 64, 2 + (i + 1) * 64).toLowerCase();
  const l = s.by === "across" && s.mark ? r.logs.find((x) => sameAddr(x.address, c?.across?.pool) && x.topics[0] === FILLED && num(x.topics[1]) === s.from && at(x, 5) === tail(word(`0x${s.mark!.slice(10, 18)}`)) && at(x, 9).endsWith(tail(s.recipient))) : undefined;
  // (an address that is a contract is given the wrapped coin)
  if (l && c) return say(isNative(s.get) && got.some((x) => sameAddr(x.coin, c.wrapped)) ? c.wrapped : s.get, units(`0x${at(l, 13)}`));
  return mine.length === 1 ? say(s.get, mine[0].units) : null;
}
/** Where a refund landed, read from the refund itself. Relay may pay back on the chain the money went to, to the recipient;
 *  a coin that was changed on the way comes back as what it was changed into. null = neither chain shows it (yet). */
async function backOf(s: Sent, tx: Hex, e: Eyes): Promise<Landed | null> {
  const r = await Promise.all([e.receipt(s.from, tx), e.receipt(s.to, tx)]), i = r.findIndex((x) => x?.ok);
  if (i < 0) return null;
  const coin = i ? s.get : s.coin, got = given(r[i]!, i ? s.recipient : s.owner), it = got.find((x) => sameAddr(x.coin, coin)) ?? got.at(-1);
  return { chain: i ? s.to : s.from, coin: it?.coin ?? (isNative(coin) ? coin : null), units: it?.units ? String(it.units) : null };
}

const CARRIED = "0x4641df4a962071e12719d8c8c8e5ac7fc4d97b927346a3d7a335b1f7517e133c", MESSENGER = "0x4200000000000000000000000000000000000007"; // RelayedMessage
const MIN = 60_000;
/** One look. What it gives back happened; an empty list means "nothing new", also when nothing could be read. `all`: every
 *  transfer of the book. */
export async function look(s: Sent, e: Eyes, all: readonly Sent[] = [], read: Read = new Map()): Promise<Event[]> {
  const now = e.now(), age = now - (s.sentAt ?? s.askedAt);
  if (!s.hash) {
    if (s.at !== "unknown" && !watched(s, now)) return [];
    const n = await e.count(s.from, s.owner), ripe = now - s.askedAt > (s.from === 1 ? MIN : 15_000);
    // (a count that did not go up: this wallet has sent nothing at all since)
    const f = n !== null && s.nonce !== null && n <= s.nonce ? { hash: null, whole: true } : await search(s, e, all, read);
    if (f.hash) return [{ t: "found", hash: f.hash, now }];
    return s.at !== "unknown" ? [] : f.whole && ripe ? [{ t: "absent" }] : [{ t: "unsure" }];
  }
  if (settled(s) && !watched(s, now)) return [];
  const out: Event[] = [], left = s.at === "sent" || s.at === "dropped"; // (one that was let go can still turn up)
  let here: Receipt | null = null;
  if (left || s.by === "own") {
    here = await e.receipt(s.from, s.hash);
    if (here && left) {
      // A wallet that is a contract: its own transaction is good, but nothing of it reached the bridge. The transfer stands
      // in another transaction, or it failed inside this one and the money stayed.
      if (here.ok && s.nonce === null && !here.logs.some((l) => sameAddr(l.address, boxOf(s)))) {
        const f = await search(s, e, all, read);
        return f.hash && !eq(f.hash, s.hash) ? [{ t: "replaced", hash: s.hash, by: f.hash, now }] : f.whole && age > MIN ? [{ t: "mined", hash: s.hash, ok: false, now }] : [];
      }
      out.push({ t: "mined", hash: s.hash, ok: here.ok, now });
      if (!here.ok) return out;
    }
    // No receipt, and the node does not know the number: the wallet replaced it (a higher fee, or a cancel), gave a number of
    // its own (a wallet with several owners), or its transaction never got to the chain. (That the wallet's count went up
    // proves none of these: it may be another transaction that waited before this one.)
    let gone = false;
    if (!here && left && age > (s.nonce === null ? 15_000 : 3 * MIN) && (await e.known(s.from, s.hash)) === false) {
      const n = s.nonce === null ? null : await e.count(s.from, s.owner), more = n !== null && s.nonce !== null && n > s.nonce;
      const f = more || s.nonce === null ? await search(s, e, all, read) : { hash: null, whole: n !== null };
      if (f.hash && !eq(f.hash, s.hash)) return [{ t: "replaced", hash: s.hash, by: f.hash, now }];
      gone = !f.hash && f.whole && age > (s.from === 1 ? 30 : 10) * MIN;
    }
    if (s.at === "dropped") return out;
    if (!here && gone !== s.absent) out.push({ t: gone ? "absent" : "unsure" });
    if (!here && s.by !== "own" && age < 20_000) return out;
  }
  let paid = s.paid, fill = s.fill;
  if (s.by === "own") {
    const l2 = here ? inkSide(here) : null;
    if (!l2) return out;
    out.push({ t: "seen" });
    const there = await e.receipt(s.to, l2);
    if (!there?.ok) return out;
    // (that transaction is good also when the address on Ink did not take the money: its log tells the two apart)
    const took = there.logs.some((l) => sameAddr(l.address, MESSENGER) && l.topics[0] === CARRIED);
    out.push({ t: "filled", fill: l2, odd: !took });
    if (took) out.push({ t: "proven", now });
    return out;
  }
  // the second witness: the payment itself, on the chain it went to
  const there = async (tx: Hex): Promise<Event | null> => {
    const [r, own] = await Promise.all([e.receipt(s.to, tx), s.by === "relay" && isNative(s.get) && e.paid ? e.paid(s.to, tx) : null]);
    return r?.ok && (s.by !== "across" || r.logs.some((l) => sameAddr(l.address, chainOf(s.to)?.across?.pool))) ? { t: "proven", now, came: cameOf(s, r, own) } : null;
  };
  const known = paid && fill ? await there(fill) : null;
  if (known) return [...out, known];
  // (also asked again while the payment it named is not there: that one may have been replaced by another)
  const a = await e.status(s), x = heard(s, a);
  if (x?.t === "refunded") {
    // (its transaction is looked at first; one that shows nowhere for a day is believed)
    const back = x.tx ? await backOf(s, x.tx, e) : null;
    return [...out, x.tx && !back && age < 1_440 * MIN ? { t: "expired" } : { ...x, back, now }];
  }
  if (x) { out.push("now" in x ? { ...x, now } : x); if (x.t === "filled") { paid = true; fill = x.fill ?? fill; } }
  // Across's own server does not answer: its contract on the other chain says it as well
  else if (s.by === "across" && a.status !== 200 && a.status !== 404) {
    const f = await filledThere(s, here ?? (s.at === "sent" ? null : await e.receipt(s.from, s.hash)), e);
    if (f) return [...out, { t: "filled", fill: f, odd: false }, (await there(f)) ?? { t: "proven", now }];
  }
  if (!paid) return out;
  if (fill) {
    const p = eq(fill, s.fill) ? null : await there(fill);
    if (p) out.push(p);
  } else if (s.before !== null) {
    const b = await e.balance(s.to, s.get, s.recipient);
    if (b !== null && b >= BigInt(s.before) + BigInt(s.least)) out.push({ t: "proven", now });
  }
  return out;
}

/** How long until the next look: close together at first, then slower. null = no more looks. */
export function pace(s: Sent, now: number): number | null {
  if (!s.hash) return s.at === "unknown" ? (s.absent ? 30_000 : 6_000) : watched(s, now) ? 60_000 : null;
  if (settled(s)) return watched(s, now) ? 60_000 : null;
  const age = now - (s.minedAt ?? s.sentAt ?? s.askedAt);
  return age < 40_000 ? 2_000 : age < 3 * MIN ? 5_000 : age < 20 * MIN ? 15_000 : 60_000;
}

/** Timers and "is the page in view", handed in. */
export interface Beat { later(ms: number, f: () => void): () => void; visible(): boolean }
/** Looks after every transfer that is not finished, each at its own pace, while the page is in view. */
export class Follower {
  private book: Book; private eyes: Eyes; private t: Beat;
  private next = new Map<string, () => void>();
  private busy = new Map<string, Promise<void>>();
  private read: Read = new Map();
  private on = false;
  private quiet = (): void => {};
  constructor(book: Book, eyes: Eyes, t: Beat) { this.book = book; this.eyes = eyes; this.t = t; }
  start(): void { if (this.on) return; this.on = true; this.quiet = this.book.subscribe(() => this.plan()); this.now(); }
  stop(): void { this.on = false; this.quiet(); for (const s of this.next.values()) s(); this.next.clear(); }
  /** All of them at once: the page came back, or something was just sent. */
  now(): void { if (this.on && this.t.visible()) for (const s of this.book.all()) if (pace(s, this.eyes.now()) !== null) void this.look(s.id); }
  /** One look at one of them (the one that is under way, when there is one). */
  look(id: string): Promise<void> {
    const on = this.busy.get(id);
    if (on) return on;
    this.next.get(id)?.(); this.next.delete(id);
    const s = this.book.all().find((x) => x.id === id);
    if (!s) return Promise.resolve();
    const run = (async () => {
      try { for (const e of await look(s, this.eyes, this.book.all(), this.read)) this.book.tell(id, e); } catch { /* looked at again */ }
      this.busy.delete(id);
      this.plan();
    })();
    this.busy.set(id, run);
    return run;
  }
  /** "I did not confirm it": let go only when a look that began after this finds nothing on the chain. */
  async letGo(id: string): Promise<boolean> {
    await this.busy.get(id);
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
