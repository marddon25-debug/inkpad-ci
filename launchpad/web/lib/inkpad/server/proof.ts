import "server-only";
// Can the tokens at the top of the list be sold again?
//
// The list goes by what is traded in a day, and that can be made: on 2026-12-24 its first two tokens showed $2.05 and $1.39 million
// a day, all of it one contract trading with itself, and whoever bought either of them got a thousandth of the money back. Their own
// pages find that out and offer no buy (swap/tried.ts). Here the same small buy and sale is played for the first tokens of the list,
// so that it does not open with such a token, nor sends anybody there as "the one that most people mean".
//
// A node plays both trades and forgets them: nothing is signed and nothing is sent. Only what is certain counts against a token: its
// buy went through, its sale went through, and by the best of its ways less than half of the money came back. One that no node
// played, or that this site cannot trade, is left where it stands.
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

/** One token to look at: the ways to it, the deepest first, each with the dollars in its pool. Worked out only when it is its turn. */
export interface ToProve { token: string; ways: () => readonly { way: Route; usd: number }[] }
interface Proven { at: number; /** what came back, 0 to 1; null: not one of its ways could be played both ways */ back: number | null }

/** How many of them are looked at, how long a good answer stands and how long any other one. */
export const PROVE_FIRST = 40;
const GOOD_MS = 6 * 3_600_000, OTHER_MS = 3_600_000, HALF_HOUR = 1_800_000, ROUND_MS = 45_000, ONE_MS = 12_000, AGAIN_MS = 60_000;
const known = new Map<string, Proven>(), kept = keepFor("sold"), slotNow = () => Math.floor(Date.now() / HALF_HOUR);
/** (what the site itself takes of a trade: the figure is the one that the token's page comes to) */
const FEE = { bps: 30, recipient: INK_DEV_WALLET as Address };

/** What a small buy and the sale right after it left of the money, 0 to 1, where that was less than half. undefined: nothing is known
 *  against this token. */
export function lostIn(token: string): number | undefined {
  const back = known.get(token)?.back ?? null;
  return back !== null && back < LEAST_BACK ? back : undefined;
}
const isDue = (token: string): boolean => { const p = known.get(token); return !p || Date.now() - p.at > (p.back !== null && p.back >= LEAST_BACK ? GOOD_MS : OTHER_MS); };

const ask: Ask = (method, params) => (node().request as (q: { method: string; params: unknown }) => Promise<unknown>)({ method, params });
/** The best of its ways. One good way is enough; a token is called a trap only when all of them are. */
async function look(t: ToProve, eth: number): Promise<Proven | null> {
  let best: number | null = null, played = 0;
  const ways = t.ways();
  for (const { way, usd } of ways) {
    // (nobody here knows whether some of its transfers arrive short: it is traded as if they did, like on its page)
    const route: Route = way.via === "uni" ? { ...way, taxed: true } : way;
    const trial = await within(playFitting((amount) => tryOut(ask, route, amount, FEE), fitsPool(usd, eth)), ONE_MS).catch(() => null);
    if (!trial) continue;
    played++;
    if (trial.buys && trial.back !== null) best = Math.max(best ?? 0, trial.back);
    if (best !== null && best >= LEAST_BACK) break;
  }
  // (a way that nobody played may be the good one: that is no answer yet)
  return best !== null && best >= LEAST_BACK ? { at: Date.now(), back: best } : ways.length && played < ways.length ? null : { at: Date.now(), back: best };
}

/** What another server found out within the last hour and a half: a new one begins with that. */
let recalled: Promise<void> | null = null, written = 0;
export const recallProofs = (): Promise<void> => (recalled ??= within((async () => {
  const now = slotNow(), texts = await Promise.all([now, now - 1, now - 2].map((s) => kept.get(`${s}`))), i = texts.findIndex((x) => !!x);
  if (i < 0) return;
  for (const [token, at, back] of JSON.parse(texts[i]!) as [string, number, number | null][]) if (!known.has(token)) known.set(token, { at, back });
  if (i === 0) written = now;
})(), 5_000).catch((e) => console.warn("[ink] kept proofs unread:", (e as Error)?.message)));

let going: Promise<void> | null = null, next = 0;
/** Looks at those that are due. Never two rounds at a time, and nobody waits for one. */
export function prove(list: readonly ToProve[], eth: number): Promise<void> | null {
  if (going || !(eth > 0) || Date.now() < next) return null;
  next = Date.now() + AGAIN_MS;
  const round = async (): Promise<void> => {
    await recallProofs();
    const first = list.slice(0, PROVE_FIRST), due = first.filter((t) => isDue(t.token)), end = Date.now() + ROUND_MS;
    let missed = 0;
    await mapLimited(due, 3, async (t) => {
      const p = Date.now() < end && missed < 6 ? await look(t, eth).catch(() => null) : null;
      if (p) known.set(t.token, p); else missed++;
    });
    if (missed) console.warn(`[ink] ${missed} of ${due.length} tokens not tried out`);
    if (known.size > 2_000) for (const [token, p] of known) if (Date.now() - p.at > GOOD_MS) known.delete(token);
    // (kept once in half an hour, and only a whole round: the first one that is kept stays)
    if (written === slotNow() || missed || !first.length) return;
    written = slotNow();
    await kept.put(`${written}`, JSON.stringify([...known].filter(([, p]) => Date.now() - p.at < GOOD_MS).map(([token, p]) => [token, p.at, p.back])));
  };
  return (going = within(round(), ROUND_MS + 20_000).finally(() => { going = null; }));
}
