// What of the money is gone on the way, and when the page has to say so before a wallet is asked.
//
// A bridge that changes the coin does it in whatever pool there is. A large amount in a small pool, or a wrong price at the bridge,
// can take a good part of it, and the page had that only in the figure named "Cost". So every transfer is weighed here:
//
//   half or more would be lost    it is not made
//   a tenth or more               the button says how much, and only the second press goes on
//   nobody can say                the same
//   less than a dollar            nobody is asked: a small amount pays the same few cents as a large one
//
// Two coins of one kind (ETH, dollars, BTC) say it themselves. Of two different ones this site's prices tell it, or the bridge's own
// dollars where this site has none. Where both are known, the worse of the two is asked about.
//
// Pure. Tested in scripts/inkpad-bridge-lost.test.mjs.
import { coinOf } from "./chains";
import type { Ask, Offer } from "./types";
import { worth, type Prices } from "./worth";

/** Hundredths of a percent. */
export const LOST_ASK = 1_000, LOST_STOP = 5_000;
/** What was agreed to covers this much more: figures move from one second to the next. */
const DRIFT = 300;
const SMALL_USD = 1;

export interface Lost {
  /** hundredths of a percent of what is sent that do not arrive; null: nobody can say */ bps: number | null;
  /** what is sent, in dollars; null = not known */ usd: number | null;
  verdict: "fine" | "ask" | "stop";
}
const gone = (gave: number | null, came: number | null): number | null => (gave !== null && came !== null && gave > 0 ? Math.min(1, Math.max(0, 1 - came / gave)) : null);
/** `own`: the part that is gone by this site's word, `theirs` by the bridge's; `usd`: what is sent. */
function judge(own: number | null, theirs: number | null, usd: number | null): Lost {
  const sure = own ?? theirs;
  if (sure === null) return { bps: null, usd, verdict: "ask" };
  const most = Math.max(sure, theirs ?? 0), say = (n: number, verdict: Lost["verdict"]): Lost => ({ bps: Math.round(n * 10_000), usd, verdict });
  if (usd !== null && usd * most < SMALL_USD) return say(most, "fine");
  return sure >= LOST_STOP / 10_000 ? say(sure, "stop") : say(most, most >= LOST_ASK / 10_000 ? "ask" : "fine");
}
export function lostOf(a: Ask, r: Pick<Offer, "out" | "feeUsd">, p: Prices): Lost {
  const x = coinOf(a.from, a.coin), y = coinOf(a.to, a.get), i = worth(x, a.amount, p), o = worth(y, r.out, p);
  if (x && y && x.usd !== null && x.usd === y.usd) return judge(gone(Number(a.amount) / 10 ** x.decimals, Number(r.out) / 10 ** y.decimals), null, i);
  const sent = i ?? (o !== null && r.feeUsd !== null ? o + r.feeUsd : null);
  return judge(gone(i, o), sent !== null && r.feeUsd !== null ? gone(sent, sent - r.feeUsd) : null, sent);
}
/** The same from dollars alone, [what is sent, what arrives], by this site's prices and by the bridge's: Solana's card. */
export const lostBy = (own: readonly [number | null, number | null], theirs: readonly [number | null, number | null]): Lost => judge(gone(...own), gone(...theirs), own[0] ?? theirs[0]);
/** Whether what somebody agreed to lose covers what it is now. null: a loss that nobody could tell. */
export const agreedTo = (bps: number | null, now: Lost): boolean => (bps === null || now.bps === null ? bps === now.bps : now.bps <= bps + DRIFT);
/** Of several transfers the one that has to be told about first. */
export const worst = (l: readonly Lost[]): Lost | null => [...l].sort((m, n) => rank(n) - rank(m) || (n.bps ?? 0) - (m.bps ?? 0))[0] ?? null;
const rank = (l: Lost): number => (l.verdict === "stop" ? 3 : l.verdict === "fine" ? 0 : l.bps === null ? 1 : 2);

const about = (bps: number): string => (bps >= 9_950 ? "more than 99%" : `about ${Math.round(bps / 100)}%`);
/** What stands above the button. `money` writes dollars. */
export function lostLine(l: Lost, money: (usd: number) => string, who = ""): string {
  if (l.bps === null) return `${who}The price of this transfer could not be checked. You may get far less than it is worth.`;
  const stop = l.verdict === "stop", would = stop ? "would " : "", left = 1 - l.bps / 10_000;
  const say = l.usd !== null ? `you ${would}send ${money(l.usd)} and get about ${money(l.usd * left)} worth.` : `you ${would}lose ${about(l.bps)} on the way.`;
  return `${who}${stop ? `This transfer is blocked: ${say}` : `${say[0].toUpperCase()}${say.slice(1)}`} ${stop ? "Send less, or pick another coin." : "A smaller amount, or another coin, can cost less."}`;
}
/** The same in a few words, where the button floats over the page. */
export const lostShort = (l: Lost): string => (l.bps === null ? "The price could not be checked" : `You would lose ${about(l.bps)} on the way`);
/** What the button says once it was pressed: the next press does it. */
export const lostPress = (l: Pick<Lost, "bps">, verb: "Bridge" | "Send"): string => `${verb} anyway${l.bps === null ? "" : `, lose ${about(l.bps)}`}`;
