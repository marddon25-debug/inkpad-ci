// The big-buy toast queue (components/starknet/BigBuyToasts.tsx): one toast at a time, each ~4 s; past QUEUE_MAX
// waiting the oldest waiting is dropped; a transaction is never shown twice (the seen set persists for the session).
// Pure: scripts/sn-big-buys.test.mjs.
import type { BigBuyEvent } from "./priceBus";

export const TOAST_MS = 4_000;
export const QUEUE_MAX = 5;
export const SEEN_MAX = 500;

export interface ToastQueue { showing: BigBuyEvent | null; waiting: BigBuyEvent[]; seen: string[] }
export const emptyQueue = (seen: string[] = []): ToastQueue => ({ showing: null, waiting: [], seen });

const txKey = (h: string) => { try { return "0x" + BigInt(h).toString(16); } catch { return String(h).toLowerCase(); } };

/** A new big buy: ignored when its tx was seen; else shown at once when nothing is, or queued (oldest dropped past max). */
export function enqueue(q: ToastQueue, b: BigBuyEvent): ToastQueue {
  const k = txKey(b.txHash);
  if (q.seen.includes(k)) return q;
  const seen = [...q.seen, k].slice(-SEEN_MAX);
  if (!q.showing) return { showing: b, waiting: q.waiting, seen };
  return { showing: q.showing, waiting: [...q.waiting, b].slice(-QUEUE_MAX), seen };
}

/** The shown toast is done (timer or close): the next waiting one, if any. */
export function advance(q: ToastQueue): ToastQueue {
  const [next, ...rest] = q.waiting;
  return { showing: next ?? null, waiting: rest, seen: q.seen };
}
