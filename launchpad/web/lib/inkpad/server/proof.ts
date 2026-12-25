import "server-only";
// Can the tokens at the top of the list be sold again?
//
// The list goes by what is traded in a day, and that can be made: on 2026-12-24 its first two tokens showed $2.05 and $1.39 million
// a day, all of it one contract trading with itself, and whoever bought either of them got a thousandth of the money back. Their own
// pages find that out and offer no buy (swap/tried.ts). Here the same small buy and sale is played for the first tokens of the list,
// so that it does not open with such a token, nor sends anybody there as "the one that most people mean".
//
// A node plays both trades and forgets them: nothing is signed and nothing is sent. Only what is certain counts against a token: its
// buy went through, its sale went through, in the very pool that it is traded in, and by the best of its ways less than half of the
// money came back (a small pool beside that one is no way to go by: slightOnes in ../market.ts). One that no node played, or that this site cannot trade, is left where it stands. So is one whose own pool this
// site cannot use: anybody can open another one for any token, with a fee that keeps nearly everything, and that says nothing
// about the token.
//
// Tested in scripts/inkpad-second-market.test.mjs.
import type { Address } from "viem";
import { INK_DEV_WALLET } from "../devShare";
import { fitsPool, playFitting, tryOut } from "../swap/tried";
import { LEAST_BACK } from "../swap/works";
import type { Ask } from "../swap/receipt";
import type { Route } from "../swap/route";
import { mapLimited } from "../../server/cache";
import { within } from "../../within";
import { keepFor } from "./keep";
import { node } from "./poolState";

/** One token to look at: the ways to it, each with the dollars in its pool and whether that is the one it is traded in. Worked out only
 *  when it is its turn. */
export interface ToProve { token: string; /** launched within the hour */ young?: boolean; ways: () => readonly { way: Route; usd: number; main: boolean }[] }
interface Proven { at: number; /** what came back, 0 to 1; null: nothing that could be held against it */ back: number | null }

/** How many of them are looked at, and how long an answer stands: a good one; one against the token, or against one that was launched within
 *  the hour, where it may only be a tax of its first minutes; none at all. */
export const PROVE_FIRST = 40;
const GOOD_MS = 6 * 3_600_000, TRAP_MS = 600_000, YOUNG_MS = 110_000, OTHER_MS = 3_600_000, HALF_HOUR = 1_800_000, ROUND_MS = 45_000, ONE_MS = 12_000, AGAIN_MS = 60_000;
const known = new Map<string, Proven>(), kept = keepFor("sold"), slotNow = () => Math.floor(Date.now() / HALF_HOUR);
/** (what the site itself takes of a trade: the figure is the one that the token's page comes to) */
const FEE = { bps: 30, recipient: INK_DEV_WALLET as Address };

/** What a small buy and the sale right after it left of the money, 0 to 1, where that was less than half. undefined: nothing is known
 *  against this token. */
export function lostIn(token: string): number | undefined {
  const back = known.get(token)?.back ?? null;
  return back !== null && back < LEAST_BACK ? back : undefined;
}
const isDue = ({ token, young }: ToProve): boolean => { const p = known.get(token); return !p || Date.now() - p.at > (p.back === null ? OTHER_MS : p.back >= LEAST_BACK ? GOOD_MS : young ? YOUNG_MS : TRAP_MS); };

const ask: Ask = (method, params) => (node().request as (q: { method: string; params: unknown }) => Promise<unknown>)({ method, params });
/** The best of its ways. One good way is enough; a token is called a trap only when all of them are, its own pool among them. A pool with next to nothing in
 *  it beside its own one is no good way while that one keeps most of the money, or nobody has played it: strangers open such small ones beside a trap.
 *  "later": the board that the ways come from does not know its pools yet (it is some minutes old, and the token is younger).
 *  "silent": a way that nobody played may be the good one: that is no answer yet. */
async function look(t: ToProve, eth: number): Promise<Proven | "later" | "silent"> {
  let best: number | null = null, played = 0, own = false, doubt = false;
  const ways = t.ways();
  if (!ways.length) return "later";
  for (const { way, usd, main } of ways) {
    // (nobody here knows whether some of its transfers arrive short: it is traded as if they did, like on its page)
    const route: Route = way.via === "uni" ? { ...way, taxed: true } : way;
    const trial = await within(playFitting((amount) => tryOut(ask, route, amount, FEE), fitsPool(usd, eth)), ONE_MS).catch(() => null);
    if (!trial) { doubt ||= main; continue; }
    played++;
    const back = trial.buys ? trial.back : null;
    if (back === null) continue;
    own ||= main;
    if (back < LEAST_BACK) { best = Math.max(best ?? 0, back); doubt ||= main; }
    else if (!(doubt && route.via === "uni" && route.slight)) return { at: Date.now(), back };
  }
  if (played < ways.length) return "silent";
  // (one that was found to be a trap and then refuses the test is no better for that)
  return { at: Date.now(), back: own ? best : ways.some((w) => w.main) ? lostIn(t.token) ?? null : null };
}

/** What another server found out within the last hour and a half, or else within the day: a new one begins with that, and what is old in it
 *  is what it looks at first. (After a quiet night the traps of the evening would lead its first list otherwise, for a minute.) */
let recalled: Promise<void> | null = null, written = 0, writtenLong = 0;
const LONG = 4, longNow = () => Math.floor(slotNow() / LONG), A_DAY = Array.from({ length: 13 }, (_, i) => i);
const newest = async (keys: readonly string[]): Promise<{ i: number; text: string } | null> => { const texts = await Promise.all(keys.map((k) => kept.get(k))), i = texts.findIndex((x) => !!x); return i < 0 ? null : { i, text: texts[i]! }; };
export const recallProofs = (): Promise<void> => (recalled ??= within((async () => {
  const now = slotNow(), long = longNow(), near = await newest([now, now - 1, now - 2].map(String)), of = near ?? (await newest(A_DAY.map((i) => `long:${long - i}`)));
  if (!of) return;
  for (const [token, at, back] of JSON.parse(of.text) as [string, number, number | null][]) if (!known.has(token)) known.set(token, { at, back });
  if (near?.i === 0) written = now;
})(), 5_000).catch((e) => console.warn("[ink] kept proofs unread:", (e as Error)?.message)));

let going: Promise<void> | null = null, next = 0;
/** Looks at those that are due. Never two rounds at a time, and nobody waits for one. */
export function prove(list: readonly ToProve[], eth: number): Promise<void> | null {
  if (going || !(eth > 0) || Date.now() < next) return null;
  next = Date.now() + AGAIN_MS;
  const round = async (): Promise<void> => {
    await recallProofs();
    const due = list.filter(isDue), end = Date.now() + ROUND_MS, silent: string[] = [];
    let unasked = 0;
    await mapLimited(due, 3, async (t) => {
      if (Date.now() >= end || silent.length >= 6) { unasked++; return; }
      const p = await look(t, eth).catch(() => "silent" as const);
      if (p === "silent") silent.push(t.token); else if (p !== "later") known.set(t.token, p);
    });
    if (silent.length || unasked) console.warn(`[ink] ${silent.length + unasked} of ${due.length} tokens not tried out`);
    // One or two that no node plays: that is about them. They wait ten minutes, and what is known of the others is kept. (More than that,
    // or a round that did not come to its end: the nodes are the trouble, and the next round begins where this one stopped.)
    const whole = !unasked && silent.length <= Math.max(1, list.length / 10);
    // (one that something is known against is no better for its silence)
    if (whole) for (const token of silent) { const back = lostIn(token) ?? null; known.set(token, { at: Date.now() - (back === null ? OTHER_MS - TRAP_MS : 0), back }); }
    if (known.size > 2_000) for (const [token, p] of known) if (Date.now() - p.at > GOOD_MS) known.delete(token);
    // (kept once in half an hour: the first one that is kept stays)
    if (written === slotNow() || !whole || !list.length) return;
    written = slotNow();
    const text = JSON.stringify([...known].filter(([, p]) => Date.now() - p.at < GOOD_MS).map(([token, p]) => [token, p.at, p.back]));
    await kept.put(`${written}`, text);
    if (writtenLong !== longNow()) { writtenLong = longNow(); await kept.put(`long:${writtenLong}`, text); }
  };
  return (going = within(round(), ROUND_MS + 20_000).finally(() => { going = null; }));
}
