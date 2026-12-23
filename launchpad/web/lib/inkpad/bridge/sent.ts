// One transfer from the moment the wallet is opened until it has arrived. Pure: what happened goes in, the next state comes
// out. Tested over every order of events in scripts/inkpad-bridge.test.mjs.
//
// The rules people's money depends on:
//   - it is written down before the wallet opens, so a closed page or a silent wallet leaves a trace;
//   - once a transaction number exists, nothing but the chain itself makes the transfer free to be sent again: it failed
//     there, or no node has it after many minutes and the person says so as well. "Could not be read" is "checking";
//   - a refund makes it free only when the money came back to who sent it (paidOut);
//   - "arrived" needs two witnesses: the bridge says it paid out, and the payment is found on the chain it went to.
import type { Addr } from "./chains";
import type { By, Hex } from "./types";

export type At =
  | "asking"     // the wallet is open
  | "unknown"    // it closed without a clear answer, or the page did
  | "sent"       // a transaction number exists, the chain has not confirmed it yet
  | "crossing"   // confirmed on the chain it left; the bridge has it
  | "refunding"  // the bridge did not fill it; the money is on its way back
  | "arrived" | "refunded"
  | "reverted"   // it failed on the chain it left: the money stayed
  | "dropped";   // refused in the wallet, or never sent

/** Money that landed, as its own payment on the chain says: where, as which coin, and how much (null = not said there). */
export interface Landed { chain: number; coin: Addr | null; units: string | null }

export interface Sent {
  id: string; at: At; rev: number;
  /** the browser tab that opened the wallet for it */
  tab: string;
  owner: Addr; recipient: Addr;
  from: number; coin: Addr; to: number; get: Addr;
  /** whole units as text: this is kept in the browser's storage */
  amount: string; out: string; least: string;
  by: By; via: string; seconds: number;
  target: Addr; ref: string | null; mark: Hex | null;
  /** the wallet's count of transactions, and the chain's height, just before the wallet opened */
  nonce: number | null; block: string | null;
  /** what the recipient held on the other chain at that moment, in the coin that arrives */
  before: string | null;
  askedAt: number; sentAt: number | null; minedAt: number | null; endedAt: number | null;
  hash: Hex | null; seen: boolean;
  /** the bridge says that it paid out, and with which transaction (not every bridge names it) */
  paid: boolean; fill: Hex | null;
  /** it arrived as another coin than the one asked for (the bridge says so); by Ink's own bridge: the address did not take it */
  odd: boolean;
  /** what came, once it arrived (missing, or null = not told) */
  came?: Landed | null;
  refund: Hex | null;
  /** where the refund landed (missing, or null = known from the bridge's word alone) */
  back?: Landed | null;
  /** the last look found that it is not on the chain, though the wallet gave a number or had long enough (a look that cannot
   *  tell takes this back) */
  absent: boolean;
  /** one of a list to several wallets */
  group: string | null; row: number | null;
}

export type Event =
  | { t: "hash"; hash: Hex; now: number }
  | { t: "refused"; now: number }
  | { t: "lost" }
  | { t: "found"; hash: Hex; now: number }
  | { t: "absent" }
  | { t: "unsure" }
  | { t: "letGo"; now: number }
  | { t: "mined"; hash: Hex; ok: boolean; now: number }
  /** the wallet gave its transaction another number (sped up, or a wallet with several owners) */
  | { t: "replaced"; hash: Hex; by: Hex; now: number }
  | { t: "seen" }
  | { t: "filled"; fill: Hex | null; odd: boolean; came?: Landed | null }
  | { t: "proven"; now: number; came?: Landed | null }
  | { t: "expired" }
  | { t: "refunded"; tx: Hex | null; now: number; back?: Landed | null };

const same = (a: string | null, b: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const over = (s: Sent) => s.at === "arrived" || s.at === "refunded";
const out = (s: Sent) => s.at === "sent" || s.at === "crossing" || s.at === "refunding";
/** Neither the chain nor the bridge has it yet. */
const waits = (s: Sent) => s.at === "unknown" && !s.hash || s.at === "sent" && !s.seen && !s.paid;

export function next(s: Sent, e: Event): Sent {
  const to = (p: Partial<Sent>): Sent => ({ ...s, ...p, rev: s.rev + 1 });
  if (over(s)) return s;
  switch (e.t) {
    case "hash": case "found":
      // (a dropped one can still turn up: the person confirmed it after all)
      return s.hash ? s : to({ at: "sent", hash: e.hash, sentAt: e.now, absent: false, endedAt: null });
    // (one question has one answer: a clear no counts also when nobody waited for it any more)
    case "refused": return (s.at === "asking" || s.at === "unknown") && !s.hash ? to({ at: "dropped", absent: false, endedAt: e.now }) : s;
    case "lost": return s.at === "asking" ? to({ at: "unknown" }) : s;
    case "absent": return waits(s) && !s.absent ? to({ absent: true }) : s;
    case "unsure": return waits(s) && s.absent ? to({ absent: false }) : s;
    case "letGo": return waits(s) && s.absent ? to({ at: "dropped", endedAt: e.now }) : s;
    case "mined":
      if (!same(s.hash, e.hash)) return s;
      if (!e.ok) return s.at === "sent" || s.at === "dropped" ? to({ at: "reverted", absent: false, endedAt: e.now }) : s;
      return s.at === "sent" || s.at === "dropped" || s.at === "reverted" ? to({ at: "crossing", absent: false, minedAt: e.now, endedAt: null }) : s;
    case "replaced":
      return (s.at === "sent" || s.at === "dropped" && s.absent) && same(s.hash, e.hash) ? to({ at: "sent", hash: e.by, absent: false, endedAt: null }) : s;
    case "seen": return s.hash && !s.seen && (s.at === "sent" || s.at === "crossing") ? to({ seen: true, absent: false }) : s;
    case "filled": return s.hash && out(s) && (!s.paid || !!e.fill && !same(s.fill, e.fill)) ? to({ seen: true, paid: true, absent: false, fill: e.fill ?? s.fill, odd: e.odd, came: e.came ?? null }) : s;
    // (a balance that rose without the bridge's word proves nothing)
    case "proven": return s.hash && s.paid && out(s) ? to({ at: "arrived", came: e.came ?? s.came ?? null, minedAt: s.minedAt ?? e.now, endedAt: e.now }) : s;
    case "expired": return s.hash && (s.at === "sent" || s.at === "crossing") && !s.paid ? to({ at: "refunding", seen: true }) : s;
    case "refunded": return s.hash && !s.paid && out(s) ? to({ at: "refunded", refund: e.tx, back: e.back ?? null, endedAt: e.now }) : s;
  }
}

/** Not filled, and paid out to somebody else all the same: Relay may pay a refund on the chain the money went to, to the
 *  recipient. One of Relay's whose place nobody saw counts as this too: nobody knows who has it. */
export const paidOut = (s: Sent): boolean => s.at === "refunded" && !same(s.owner, s.recipient) && (s.back ? s.back.chain === s.to : s.by === "relay");
/** The money certainly stayed with who sent it, or came back to them: the same transfer may be made again. Everything else
 *  waits. */
export const free = (s: Sent): boolean => s.at === "dropped" || s.at === "reverted" || s.at === "refunded" && !paidOut(s);
/** Nothing more will happen to it. */
export const settled = (s: Sent): boolean => over(s) || free(s);

const isSame = (s: Sent, a: { from: number; coin: string; to: number; get: string; amount: bigint; owner: string; recipient: string }) =>
  s.from === a.from && s.to === a.to && s.amount === String(a.amount) && same(s.coin, a.coin) && same(s.get, a.get) && same(s.owner, a.owner) && same(s.recipient, a.recipient);
/** The very same transfer, made earlier and not yet known to have left: the next press must not make it again. */
export const holding = (all: readonly Sent[], a: Parameters<typeof isSame>[1]): Sent | undefined => all.find((s) => (s.at === "asking" || s.at === "unknown" || s.at === "sent") && isSame(s, a));

/** The three steps a person reads. A step is done only when it was proven. */
export function steps(s: Sent): { sent: boolean; seen: boolean; arrived: boolean } {
  const arrived = s.at === "arrived", mined = arrived || s.minedAt !== null && s.at !== "reverted" && s.at !== "dropped";
  return { sent: mined, seen: arrived || mined && s.seen, arrived };
}

/** It takes longer than this bridge said: five times its own time, and never under three minutes. */
export const late = (s: Sent, now: number): boolean => !settled(s) && s.hash !== null && now - (s.minedAt ?? s.sentAt ?? s.askedAt) > Math.max(180, s.seconds * 5) * 1000;
