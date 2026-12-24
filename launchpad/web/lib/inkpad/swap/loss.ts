// What a trade takes from the one who makes it beyond the price, and whether it may go out like that.
//
// On 2026-12-24 a buy of 0.083 ETH went through a pool that keeps 85% of every trade and held two dollars. More than nine tenths of it
// were gone; the page had both figures in small print, and one press sent it. Anybody can open such a pool for any token, and
// strangers do, minutes after a token starts. So every buy and every sale is weighed here before a wallet sees it:
//
//   a buy that would lose half or more      is not sent, however often the button is pressed
//   a trade that would lose 15% or more     goes out on a second press, with what it loses beside the button
//   a trade whose price nobody can check    the same
//   a sale                                  is never refused: whoever holds a token must be able to leave, at any price
//
// Pure. Tested in scripts/inkpad-loss.test.mjs.

/** Hundredths of a percent. From here on a trade is asked for twice, and a buy is not made. */
export const LOSS_ASK = 1_500, LOSS_STOP = 5_000;
/** The same against the token's real market, whose price here can be a moment old: a little wider. */
const PRICE_ASK = 3_000;
/** The same for a buy and the sale right after it (the test trade): it pays every fee twice. */
const SALE_ASK = 2_500;
/** A figure moves a little from one second to the next: what was agreed to covers this much more. */
const DRIFT = 300;

/** A played trade, as the engine tells it: what is really paid and what arrives, in the smallest units. */
export interface Played { side: "buy" | "sell"; used: bigint; out: bigint; impactBps: number | null; feesBps: number | null }
/** What else is known about it. */
export interface Beside {
  /** wei for the token's smallest unit where it is really traded, when this trade goes through another pool, or when nothing else tells what it loses */ price?: number;
  /** that price is the page's own and can be some seconds behind: it is asked about, it never ends a buy */ behind?: boolean;
  /** what a small buy and the sale right after it leave of the money by this way, 0 to 1 */ back?: number | null;
  /** what bringing the money over from another chain takes of it, in hundredths of a percent */ carryBps?: number;
}
export interface Weighed {
  /** hundredths of a percent of what is given that are gone; null: nobody can say */ bps: number | null;
  /** what takes the most of it: fees and taxes; the size of the trade; a price far from the token's real one; what selling it again
   *  would cost; the way over from another chain */ by: "fees" | "size" | "price" | "sale" | "carry" | null;
  verdict: "fine" | "ask" | "stop";
  /** a smaller amount would not lose that much */ less: boolean;
}

const part = (bps: number | null | undefined): number => Math.min(1, Math.max(0, (bps ?? 0) / 10_000));

export function weigh(t: Played, b: Beside = {}): Weighed {
  const buy = t.side === "buy", fees = part(t.feesBps), size = t.impactBps === null ? null : part(t.impactBps), carry = buy ? part(b.carryBps) : 0;
  const given = Number(t.used), got = Number(t.out), price = b.price && b.price > 0 && Number.isFinite(b.price) ? b.price : 0, fair = buy ? given / (price || Infinity) : given * price;
  /** against the pool's own price, and against the token's real one */
  const own = size === null ? null : 1 - (1 - fees) * (1 - size), off = fair > 0 ? Math.max(0, 1 - got / fair) : null;
  const over = (x: number) => 1 - (1 - x) * (1 - carry), limit = buy ? LOSS_STOP / 10_000 : Infinity;
  const all: { x: number; ask: number; by: NonNullable<Weighed["by"]>; small: number; end?: number }[] = [];
  // (a sale where the pool's own price is far above the real one loses nothing that the token was worth: the real price counts. Where
  // the two are the same, it is the pool's own doing)
  const alike = own !== null && off !== null && Math.abs(off - own) <= 0.05, far = off !== null && (buy || !alike);
  if (own !== null && (buy || off === null || alike)) all.push({ x: over(own), ask: LOSS_ASK, by: carry > Math.max(fees, size!) ? "carry" : fees >= size! || fees >= LOSS_STOP / 10_000 ? "fees" : "size", small: over(fees) });
  if (far) all.push({ x: over(off!), ask: PRICE_ASK, by: "price", end: b.behind ? Infinity : limit, small: over(1 - Math.min(1, (1 - off!) / Math.max(1e-9, 1 - (size ?? 0)))) });
  const known = all.length > 0;
  if (buy && typeof b.back === "number") all.push({ x: Math.min(1, Math.max(0, 1 - b.back)), ask: SALE_ASK, by: "sale", small: 1 - b.back });
  // what weighs most is what is told: one that ends the trade before one that asks. (Of two about alike it is the pool's own: what it
  // keeps and what the size does say more than "the price is far off")
  const rank = (m: (typeof all)[number]) => (m.x >= (m.end ?? limit) ? 2 : m.x >= m.ask / 10_000 ? 1 : 0), told = (m: (typeof all)[number]) => m.x + (m.by === "price" || m.by === "sale" ? 0 : 0.05);
  const worst = [...all].sort((m, n) => rank(n) - rank(m) || told(n) - told(m))[0];
  const most = worst && rank(worst) ? worst : known ? all[0] : undefined;
  if (!most) return { bps: null, by: null, verdict: "ask", less: false };
  return { bps: Math.round(most.x * 10_000), by: most.by, verdict: rank(most) === 2 ? "stop" : rank(most) === 1 ? "ask" : "fine", less: rank(most) > 0 && most.small < (rank(most) === 2 ? limit : most.ask / 10_000) };
}

interface Carried { in: { usd: number | null }; out?: { usd?: number | null }; fees: { relayerUsd: number | null; gasUsd: number | null }; gasTopupUsd?: number | null }
/** What bringing the money over from another chain costs, in dollars: all that is paid there and does not arrive here, by the dollars
 *  that the one who carries it puts to both ends (that is several times the fees it names). Where it names only its fees, those.
 *  null: it does not say. */
export function carriedUsd(q: Carried): number | null {
  const gave = q.in.usd, came = q.out?.usd ?? null, { relayerUsd, gasUsd } = q.fees;
  if (gave !== null && came !== null) return Math.max(0, gave - came - (q.gasTopupUsd ?? 0));
  return relayerUsd === null && gasUsd === null ? null : (relayerUsd ?? 0) + (gasUsd ?? 0);
}
/** The same as a part of what is paid, in hundredths of a percent. 0: it does not say. */
export const carried = (q: Carried): number => { const gave = q.in.usd ?? 0, cost = carriedUsd(q); return gave > 0 && cost !== null ? Math.round(Math.min(1, Math.max(0, cost / gave)) * 10_000) : 0; };

/** Whether what somebody agreed to lose covers what it is now. undefined: nobody was asked. null: a loss that nobody could tell. */
export const covers = (agreed: number | null | undefined, w: Pick<Weighed, "bps">): boolean =>
  agreed !== undefined && (w.bps === null || agreed === null ? agreed === w.bps : w.bps <= agreed + DRIFT);

/** It is not sent: a buy that would lose half or more. */
export class TooDear extends Error {
  loss: Weighed;
  constructor(loss: Weighed) { super("This buy would lose too much."); this.name = "TooDear"; this.loss = loss; }
}

const percent = (bps: number): string => `${bps >= 9_950 ? "more than 99" : Math.round(bps / 100)}%`, about = (bps: number): string => (bps >= 9_950 ? percent(bps) : `about ${percent(bps)}`);
/** What stands beside the button. `usd`: dollars that a buy pays or a sale brings, 0 = not known. `money` writes them. */
export function lossLine(w: Weighed, side: "buy" | "sell", o: { usd: number; /** dollars that the sold tokens are worth, when that is known */ worth?: number; token: string; /** where it is really traded, when that is another place */ place?: string; feesBps?: number | null; money: (usd: number) => string }): string {
  const buy = side === "buy", stop = w.verdict === "stop", start = stop ? "This buy is blocked: " : "";
  const say = (s: string) => (start ? start + s : s[0].toUpperCase() + s.slice(1));
  if (w.bps === null) return "The price of this trade could not be checked. You may get far less than it is worth.";
  if (w.by === "sale") return say(`a test buy and the sale right after it lost ${percent(w.bps)} of the money.`);
  const left = 1 - w.bps / 10_000, gives = buy ? o.usd : o.worth || (left > 0.0005 ? o.usd / left : 0), head = o.usd > 0 && gives > 0
    ? buy ? `you ${stop ? "would pay" : "pay"} ${o.money(o.usd)} and get about ${o.money(o.usd * left)} worth of ${o.token}.` : `you give about ${o.money(gives)} worth of ${o.token} and get ${o.money(o.usd)}.`
    : `you ${stop ? "would lose" : "lose"} ${about(w.bps)} of ${buy ? "what you pay" : "what it is worth"}.`;
  const why = w.by === "fees" ? `The pool and the fees keep ${percent(o.feesBps ?? w.bps)}.`
    : w.by === "size" ? `An amount this large moves the price against you.`
    : w.by === "carry" ? "Most of the difference is the cost of bringing the money over."
    : o.place ? `On ${o.place} it ${buy ? "costs far less" : "is worth far more"}.` : "That is far from the price on this page.";
  return `${say(head)} ${why}${stop && w.less ? " Buy less." : ""}`;
}
/** What the button says once it was pressed: the next press does it. */
export const lossPress = (w: Pick<Weighed, "bps">, side: "buy" | "sell"): string => `${side === "buy" ? "Buy" : "Sell"} anyway${w.bps === null ? "" : `, lose ${about(w.bps)}`}`;
