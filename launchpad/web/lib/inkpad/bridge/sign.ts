// From the press of the button to the wallet. Pure: what happened goes in, the next state comes out, and only a state that
// stands at "wallet" may open the wallet, with exactly the transaction it holds. Tested over every order of events in
// scripts/inkpad-bridge.test.mjs.
//
// The rules that keep what is signed equal to what is on the page:
//   - a press belongs to one ask (chains, coins, amount, wallet, recipient); any change of it ends the press;
//   - the route is asked for again after the press, and is signed within seconds of its answer. Its age is counted on the
//     browser's own running clock, never on the time of day, which can be wrong or jump;
//   - it may bring at most half a percent less than what the page showed, in the figure that is expected and in the one that is
//     promised at least; a few cents where the same kind of money stands on both sides. Less than that is shown first, and
//     needs one more press;
//   - a route that refuses on the way is left out and the next one is taken, by the same rules.
import { coinOf } from "./chains";
import type { Ask, By, Offer, Route } from "./types";

/** An answer older than this is asked for again before the wallet opens. */
export const FRESH_MS = 20_000;
/** Answers that got too old on the way: at most this many for one press, then it ends. (Refusals end by themselves: each
 *  bridge is taken once.) */
export const ROUNDS = 4;

export type At = "idle" | "fresh" | "allow" | "trial" | "wallet" | "worse" | "off";
export interface Figures { out: bigint; least: bigint; /** how much less may come without a word (missing: half a percent) */ give?: bigint }
export interface Sign {
  at: At; key: string;
  /** what the person agreed to */
  shown: Figures;
  route: Route | null; gotAt: number;
  tried: readonly By[]; late: number;
  why: string;
}
export const IDLE: Sign = { at: "idle", key: "", shown: { out: 0n, least: 0n }, route: null, gotAt: 0, tried: [], late: 0, why: "" };

/** `now` is the browser's running clock (performance.now). */
export type SignEvent =
  | { t: "press"; key: string; shown: Figures }
  | { t: "route"; route: Route; now: number }
  | { t: "allowed" }
  | { t: "approved" }
  | { t: "passed"; now: number }
  | { t: "slept" }
  | { t: "failed"; why: string }
  | { t: "nothing"; why: string }
  | { t: "ask"; key: string }
  | { t: "answered" };

/** Half a percent under what was shown, or `give` when that is less. */
export const floorOf = (shown: bigint, give?: bigint): bigint => ((half) => shown - (give !== undefined && give < half ? give : half))(shown / 200n);
/** What a person sees of a route. With the same kind of money on both sides only the fee can move: then no more may be missing
 *  than a few cents, a quarter of that fee or a fiftieth of a percent, whichever is most. */
export function shownOf(a: Ask, r: { out: bigint; least: bigint }): Figures {
  const x = coinOf(a.from, a.coin), y = coinOf(a.to, a.get), seen = { out: r.out, least: r.least };
  if (!x || !y || x.usd === null || x.usd !== y.usd) return seen;
  const one = 10n ** BigInt(y.decimals), fee = (a.amount * one) / 10n ** BigInt(x.decimals) - r.out;
  return { ...seen, give: [one / (x.usd === 1 ? 20n : x.usd === "ETH" ? 50_000n : 2_000_000n), fee / 4n, r.out / 5_000n].reduce((m, n) => (n > m ? n : m)) };
}
export const isWorse = (r: Figures, shown: Figures): boolean => r.out < floorOf(shown.out, shown.give) || r.least < floorOf(shown.least, shown.give);
/** What is expected stayed as it was; only what is promised at least went down (a bridge that promises less took over). */
export const lessSure = (r: Figures, shown: Figures): boolean => isWorse(r, shown) && r.out >= floorOf(shown.out, shown.give);

/** A press that came back because less arrives than the page said. */
export interface Worse { key: string; route: Offer; /** the best one on the page at that moment */ seen: Offer | null; /** what the person agreed to */ was: Figures }
/** The route the page stands on, and, while it is worse than what the person agreed to, what that was: the button names the new
 *  figure until it is agreed to (by the next press) or the bridges are as good as before. */
export function standing(w: Worse | null, key: string, best: Offer | null): { route: Offer | null; was: Figures | null } {
  if (!w || w.key !== key) return { route: best, was: null };
  const route = w.seen === best ? w.route : best;
  return { route, was: route && isWorse(route, w.was) ? w.was : null };
}

/** The figure got too old on the way: asked for again, a few times for one press. */
const old = (s: Sign): Sign => (s.late + 1 >= ROUNDS ? { ...s, at: "off", route: null, late: s.late + 1, why: "slow" } : { ...s, at: "fresh", route: null, late: s.late + 1 });
export function step(s: Sign, e: SignEvent): Sign {
  switch (e.t) {
    case "press": return s.at === "idle" || s.at === "worse" || s.at === "off" ? { ...IDLE, at: "fresh", key: e.key, shown: e.shown } : s;
    case "route": {
      if (s.at !== "fresh" || e.route.key !== s.key || s.tried.includes(e.route.by)) return s;
      const got = { ...s, route: e.route, gotAt: e.now };
      if (isWorse(e.route, s.shown)) return { ...got, at: "worse", shown: { ...s.shown, out: e.route.out, least: e.route.least } };
      return { ...got, at: e.route.spender ? "allow" : "trial" };
    }
    case "allowed": return s.at === "allow" ? { ...s, at: "trial" } : s;
    // (an approval is its own confirmation; the transfer is the next press, with a figure of its own)
    case "approved": return s.at === "allow" ? { ...IDLE } : s;
    case "passed":
      if (s.at !== "trial" || !s.route) return s;
      return e.now - s.gotAt <= FRESH_MS && e.now >= s.gotAt ? { ...s, at: "wallet" } : old(s);
    // (the wallet took its time to wake up, and nothing was asked of it yet)
    case "slept": return s.at === "wallet" ? old(s) : s;
    case "failed":
      if ((s.at !== "allow" && s.at !== "trial") || !s.route) return s;
      return { ...s, at: "fresh", route: null, tried: [...s.tried, s.route.by], why: e.why };
    case "nothing": return s.at === "fresh" ? { ...s, at: "off", why: e.why || s.why } : s;
    // the page's ask changed. (While the wallet is open the transaction in it stands as it is.)
    case "ask": return e.key === s.key || s.at === "wallet" ? s : { ...IDLE };
    case "answered": return s.at === "wallet" ? { ...IDLE } : s;
  }
}

/** What the wallet may be asked to sign now, or null. */
export const toSign = (s: Sign, key: string, now: number): Route | null =>
  s.at === "wallet" && s.route && s.key === key && s.route.key === key && !isWorse(s.route, s.shown) && now - s.gotAt <= FRESH_MS + 5_000 ? s.route : null;
