// What a trade takes from the one who makes it beyond the price, and whether it may go out like that.
//
// On 2026-12-24 a buy of 0.083 ETH went through a pool that keeps 85% of every trade and held two dollars. More than nine tenths of it
// were gone; the page had both figures in small print, and one press sent it. Anybody can open such a pool for any token, and
// strangers do, minutes after a token starts. So every buy and every sale is weighed here before a wallet sees it:
//
//   a buy that would lose half or more      is not sent, however often the button is pressed
//   a trade that would lose 10% or more     goes out on a second press, with what it loses beside the button
//   one that moves the price by 3% or more  the same, where that costs fifty dollars or more (0.03 ETH when nobody knows its price)
//   a trade whose price nobody can check    the same
//   a sale                                  is never refused: whoever holds a token must be able to leave, at any price
//
// Pure. Tested in scripts/inkpad-loss.test.mjs.

/** Hundredths of a percent. From here on a trade is asked for twice, and a buy is not made. */
export const LOSS_ASK = 1_000, LOSS_STOP = 5_000;
/** What the size of a trade costs is asked about earlier: from here on, where that is this many dollars or more, or this much ETH while
 *  the page does not know what one costs. (On 2026-12-24 one press sold tokens worth $715 for $609, and nothing was said: the limit was
 *  15% then.) Fees and taxes are the same for every amount and stand on the page: they are not asked about before a tenth is gone. */
const SIZE_ASK = 300, SIZE_USD = 50, SIZE_ETH = 0.03;
/** The same against the token's real market, whose price here can be a moment old: a little wider. */
const PRICE_ASK = 1_500;
/** The same for a buy and the sale right after it (the test trade): it pays every fee twice. */
const SALE_ASK = 2_000;
/** A figure moves a little from one second to the next: what was agreed to covers this much more. */
const DRIFT = 300;

/** A played trade, as the engine tells it: what is really paid and what arrives, in the smallest units. */
export interface Played { side: "buy" | "sell"; used: bigint; out: bigint; impactBps: number | null; feesBps: number | null }
/** What else is known about it. */
export interface Beside {
  /** wei for the token's smallest unit where it is really traded, when this trade goes through another pool, or when nothing else tells what it loses */ price?: number;
  /** that price is the page's own and can be some seconds behind: it is asked about, it never ends a buy */ behind?: boolean;
  /** what a small buy and the sale right after it leave of the money by this way, 0 to 1 */ back?: number | null;
  /** the same for this very amount; 0: the sale of what it brings is refused */ whole?: number | null;
  /** what bringing the money over from another chain takes of it, in hundredths of a percent */ carryBps?: number;
  /** dollars for one ETH, when that is known */ usd?: number;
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
  // (a tenth is a tenth: 1 - 0.9 is a hair less in a computer's own figures)
  const over = (x: number) => Math.round((1 - (1 - x) * (1 - carry)) * 1e9) / 1e9, limit = buy ? LOSS_STOP / 10_000 : Infinity;
  const all: { x: number; ask: number; by: NonNullable<Weighed["by"]>; small: number; end?: number; big?: boolean }[] = [];
  /** the size alone costs real money: what is bought for, or what was sold before it lost anything, by the part that the price moves */
  const costs = size !== null && own! < 1 ? ((buy ? given : got / (1 - own!)) / 1e18) * size : 0, dollar = b.usd && b.usd > 0 && Number.isFinite(b.usd) ? b.usd : 0;
  const big = size !== null && size >= SIZE_ASK / 10_000 && (dollar ? costs * dollar >= SIZE_USD : costs >= SIZE_ETH);
  // (a sale where the pool's own price is far above the real one loses nothing that the token was worth: the real price counts. Where
  // the two are the same, or the pool's own is the worse one, it is the pool's own doing; and where the other one is only the page's,
  // some seconds behind, the pool's own counts in any case: right after somebody's own large buy the page still had the price from
  // before it)
  const alike = own !== null && off !== null && Math.abs(off - own) <= 0.05, far = off !== null && (buy || !alike);
  if (own !== null && (buy || off === null || alike || b.behind || off > own)) all.push({ x: over(own), ask: LOSS_ASK, by: big && over(own) < LOSS_ASK / 10_000 ? "size" : carry > Math.max(fees, size!) ? "carry" : fees >= size! || fees >= LOSS_STOP / 10_000 ? "fees" : "size", small: over(fees), big });
  if (far) all.push({ x: over(off!), ask: PRICE_ASK, by: "price", end: b.behind ? Infinity : limit, small: over(1 - Math.min(1, (1 - off!) / Math.max(1e-9, 1 - (size ?? 0)))) });
  const known = all.length > 0;
  if (buy && typeof b.back === "number") all.push({ x: Math.min(1, Math.max(0, 1 - b.back)), ask: SALE_ASK, by: "sale", small: 1 - b.back });
  // (a token can leave the sale of a few dollars alone and keep most of a larger one)
  if (buy && typeof b.whole === "number") all.push({ x: Math.min(1, Math.max(0, 1 - b.whole)), ask: SALE_ASK, by: "sale", small: 1 - (b.back ?? b.whole) });
  // what weighs most is what is told: one that ends the trade before one that asks. (Of two about alike it is the pool's own: what it
  // keeps and what the size does say more than "the price is far off")
  const rank = (m: (typeof all)[number]) => (m.x >= (m.end ?? limit) ? 2 : m.x >= m.ask / 10_000 || m.big ? 1 : 0), told = (m: (typeof all)[number]) => m.x + (m.by === "price" || m.by === "sale" ? 0 : 0.05);
  const worst = [...all].sort((m, n) => rank(n) - rank(m) || told(n) - told(m))[0];
  const most = worst && rank(worst) ? worst : known ? all[0] : undefined;
  if (!most) return { bps: null, by: null, verdict: "ask", less: false };
  return { bps: Math.round(most.x * 10_000), by: most.by, verdict: rank(most) === 2 ? "stop" : rank(most) === 1 ? "ask" : "fine", less: rank(most) > 0 && most.small < (rank(most) === 2 ? limit : most.ask / 10_000) };
}

/** The largest part of this trade, 0 to 1, that would go out on one press: worked out from how far the whole of it moves the price, the
 *  way a pool pays for less. 0: none (its fees alone are too much, or nobody can tell). A little less than the edge, for a pool is
 *  not the same everywhere. */
export function partOf(t: Played, b: Beside = {}): number {
  if (t.impactBps === null || t.impactBps <= 0 || t.impactBps >= 10_000 || t.used <= 0n || t.out <= 0n) return 0;
  const m = t.impactBps / 10_000, deep = m / (1 - m), of = (n: bigint, k: number) => (n * BigInt(Math.round(k * 1e12))) / 10n ** 12n;
  const fine = (p: number) => weigh({ side: t.side, used: of(t.used, p), out: of(t.out, (p * (1 + deep)) / (1 + deep * p)), impactBps: ((deep * p) / (1 + deep * p)) * 10_000, feesBps: t.feesBps }, b).verdict === "fine";
  if (!fine(1e-4)) return 0;
  let lo = 1e-4, hi = 1;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (fine(mid)) lo = mid; else hi = mid; }
  return lo * 0.97;
}
/** An amount as somebody would type it: its first two figures, the rest cut off. */
export const plainly = (units: bigint): bigint => { const s = units.toString(); return s.length <= 2 ? units : BigInt(s.slice(0, 2) + "0".repeat(s.length - 2)); };
/** What to trade instead of one that is asked about or blocked for its size. 0n: nothing worth offering (a smaller amount loses as much,
 *  or only crumbs would do). */
export function instead(w: Weighed, t: Played, b: Beside = {}): bigint {
  if (w.verdict === "fine" || !w.less || (w.by !== "size" && w.verdict !== "stop")) return 0n;
  const p = partOf(t, b), paid = t.side === "buy" ? Number(t.used) * p : Number(t.out) * p;
  if (p < 0.01 || (b.usd && b.usd > 0 ? (paid / 1e18) * b.usd < 1 : paid < 5e14)) return 0n;
  return plainly((t.used * BigInt(Math.round(p * 1e9))) / 1_000_000_000n);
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

/** The older box (components/TradePanel.tsx), which a token gets that ETH does not lead to: it knows how far the trade ends below the price
 *  with every fee in it, what those fees are, and what the trade is worth in dollars (0: nobody knows, and then every size counts). */
export function olderWord(lostBps: number | null | undefined, buy: boolean, o: { feesBps?: number; usd?: number } = {}): "" | "ask" | "stop" {
  if (typeof lostBps !== "number" || !Number.isFinite(lostBps)) return "ask";
  if (lostBps >= LOSS_ASK) return buy && lostBps >= LOSS_STOP ? "stop" : "ask";
  const size = 1 - (1 - part(lostBps)) / Math.max(1e-9, 1 - part(o.feesBps)), usd = o.usd && o.usd > 0 && Number.isFinite(o.usd) ? o.usd : 0;
  return Math.round(size * 1e9) / 1e9 >= SIZE_ASK / 10_000 && (!usd || usd * size >= SIZE_USD) ? "ask" : "";
}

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
export function lossLine(w: Weighed, side: "buy" | "sell", o: { usd: number; /** dollars that the sold tokens are worth, when that is known */ worth?: number; token: string; /** where it is really traded, when that is another place */ place?: string; feesBps?: number | null; /** a smaller amount is offered beside it */ offer?: boolean; money: (usd: number) => string }): string {
  const buy = side === "buy", stop = w.verdict === "stop", start = stop ? "This buy is blocked: " : "";
  const say = (s: string) => (start ? start + s : s[0].toUpperCase() + s.slice(1));
  if (w.bps === null) return "The price of this trade could not be checked. You may get far less than it is worth.";
  if (w.by === "sale") return `${say(w.bps >= 10_000 ? `the sale of what it brings was refused in a test.` : `a test buy and the sale right after it lost ${percent(w.bps)} of the money.`)}${w.less ? (stop ? " Buy less." : " A smaller buy loses less.") : ""}`;
  // (what the sold tokens were worth: by the price that the loss is counted from, so that the two sums and the percentage agree. Where
  // the page's own figure says the same, that one: the other is worked out from a rounded percentage)
  const left = 1 - w.bps / 10_000, from = left > 0.0005 ? o.usd / left : 0;
  const gives = buy ? o.usd : o.worth && (w.by === "price" || !from || Math.abs(from / o.worth - 1) < 0.01) ? o.worth : from, head = o.usd > 0 && gives > 0
    ? buy ? `you ${stop ? "would pay" : "pay"} ${o.money(o.usd)} and get about ${o.money(o.usd * left)} worth of ${o.token}.` : `you give about ${o.money(gives)} worth of ${o.token} and get ${o.money(o.usd)}.`
    : `you ${stop ? "would lose" : "lose"} ${about(w.bps)} of ${buy ? "what you pay" : "what it is worth"}.`;
  const why = w.by === "fees" ? `The pool and the fees keep ${percent(o.feesBps ?? w.bps)}.`
    : w.by === "size" ? `An amount this large moves the price against you.`
    : w.by === "carry" ? "Most of the difference is the cost of bringing the money over."
    : o.place ? `On ${o.place} it ${buy ? "costs far less" : "is worth far more"}.` : "That is far from the price on this page.";
  return `${say(head)} ${why}${stop && w.less && !o.offer ? " Buy less." : ""}`;
}
/** What the button says once it was pressed: the next press does it. */
export const lossPress = (w: Pick<Weighed, "bps">, side: "buy" | "sell"): string => `${side === "buy" ? "Buy" : "Sell"} anyway${w.bps === null ? "" : `, lose ${about(w.bps)}`}`;
