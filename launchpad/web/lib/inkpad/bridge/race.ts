// Every bridge asked at the same time; the first good answer is shown at once and a better one takes its place. Framework
// free: the clock, the timers and the bridges are handed in, so the tests run it without waiting and without a network.
//
//   - "No route" is what a bridge answered, "busy" is that it did not answer. The first is remembered for a minute (asking
//     again would only use up the visitor's share), the second is asked again by itself, sooner first, then slower.
//   - An answer that cannot be checked is never used. It is no "no" either: the bridge is asked once more at once, and a good
//     figure from before stays up.
//   - While the page is in view the figure is asked for again every 12 seconds. The last one stays up meanwhile.
//   - The page needs a figure, a press needs a transaction. Where a bridge has a lighter question for the figure (Relay), that
//     one is asked while the page stands there, and the other only at the press.
//   - LI.FI lets one address ask 75 times in two hours: it is asked a second after the typing stopped, once for an amount,
//     and again only while it is the route that is shown. Where nobody else has a route it is asked so seldom that the two
//     hours are filled.
import { tooGood } from "./chains";
import type { Ask, By, Offer, Refusal, Route } from "./types";
import { isOffer, keyOf } from "./types";

export const LAP_MS = 12_000;
/** After the last key press, for the bridges that may be asked freely, and for LI.FI. */
export const QUIET_MS = 350, QUIET_LIFI_MS = 1_200;
/** Relay: every third lap, unless it is the one shown. */
const RELAY_MS = 30_000, LIFI_MS = 40_000, LIFI_ALONE_MS = 110_000;
/** A bridge that said no is left alone this long for the same ask. */
export const NO_MS = 60_000;
/** A figure older than this is not shown any more. (Nothing is ever signed without asking again.) */
export const KEEP_MS = 60_000;
/** LI.FI's, where there is no other. */
const KEEP_ALONE_MS = 180_000;
const AGAIN_MS = [2_000, 4_000, 8_000, 15_000];
/** After the press: a bridge that is silent this long is not waited for alone. */
const SLOW_MS = 2_500;
/** After the press, when nobody took it and one of them was only busy: it is asked again after these rests, for about a minute
 *  in all. (Relay counts its questions by the minute, and for many pairs there is only Relay.) */
export const PRESS_MS: readonly number[] = [3_000, 6_000, 10_000, 15_000, 20_000];

export interface Bridge {
  by: By;
  serves(a: Ask): boolean;
  /** the answer that can be signed */
  ask(a: Ask): Promise<Route | Refusal>;
  /** the figure alone, where the bridge has a lighter question for it */
  look?(a: Ask): Promise<Offer | Refusal>;
}
/** Whoever waits for a press: does it still stand; and a word that the bridges are busy and are asked again. */
export interface Watch { still(): boolean; busy(): void }
export interface Worth {
  /** dollars (or any one measure) an amount of the coin that arrives is worth; null = no price */
  out(a: Ask, out: bigint): number | null;
  /** the same measure for the gas of a route */
  gas(a: Ask, r: Offer): number | null;
}

/** Quick ones first: a slower bridge wins only when it brings clearly more. LI.FI's transactions can be proven in part only,
 *  so it has to be a hair better. */
const speed = (r: Offer) => (r.seconds <= 30 ? 1 : r.seconds <= 300 ? 0.99 : 0.97) * (r.by === "lifi" ? 0.999 : 1);
export function scoreOf(a: Ask, r: Offer, w: Worth): number {
  const usd = w.out(a, r.out), gas = w.gas(a, r);
  return (usd !== null && gas !== null ? Math.max(0, usd - gas) : Number(r.out)) * speed(r);
}
const ORDER: readonly By[] = ["across", "relay", "own", "lifi"];
const BARE: Worth = { out: () => null, gas: () => null };
/** One measure for all of them: dollars when every one has a price, else the coin itself. Two measures in one list would sort it at random. */
const measure = (a: Ask, routes: readonly Offer[], w: Worth): Worth => (routes.every((r) => w.out(a, r.out) !== null && w.gas(a, r) !== null) ? w : BARE);
export const ranked = <T extends Offer>(a: Ask, routes: readonly T[], w: Worth): T[] => {
  const use = measure(a, routes, w);
  return [...routes].sort((x, y) => scoreOf(a, y, use) - scoreOf(a, x, use) || x.seconds - y.seconds || ORDER.indexOf(x.by) - ORDER.indexOf(y.by));
};

export type State = "idle" | "asking" | "route" | "none" | "small" | "large" | "busy";
export interface View {
  state: State; key: string;
  /** the one to use: the person's own pick (or the one a press came back with) while it answers, else the best */
  best: Offer | null;
  /** all of them, best first */
  routes: readonly Offer[];
  /** bridges that have not answered yet */
  waiting: number;
  /** the most a bridge takes, when that is why there is no route */
  limit: bigint | null;
}
export const EMPTY: View = { state: "idle", key: "", best: null, routes: [], waiting: 0, limit: null };

export interface Tools {
  bridges: readonly Bridge[];
  worth: Worth;
  now(): number;
  later(ms: number, f: () => void): () => void;
  visible(): boolean;
  /** how many LI.FI questions are left for this visitor, and one more asked */
  lifiLeft(): number; lifiAsked(): void;
}

interface Slot { route: Offer | null; at: number; no: Refusal | null; noAt: number; asking: boolean; fails: number; askedAt: number }
const SLOT: Slot = { route: null, at: 0, no: null, noAt: 0, asking: false, fails: 0, askedAt: -Infinity };

export class Quotes {
  private t: Tools;
  private ask: Ask | null = null;
  private key = "";
  private slots = new Map<By, Slot>();
  private timers = new Map<string, () => void>();
  private subs = new Set<() => void>();
  private paused = false;
  private pick: By | null = null;
  private kept: By | null = null;
  private last: By | null = null;
  private view: View = EMPTY;
  /** what a bridge said no to, kept over other amounts: going back to an amount does not ask it again */
  private said = new Map<string, { no: Refusal; at: number }>();

  constructor(t: Tools) { this.t = t; }
  subscribe = (f: () => void): (() => void) => { this.subs.add(f); return () => { this.subs.delete(f); }; };
  get = (): View => this.view;

  /** The page's ask, or null while there is nothing to ask about. */
  want(a: Ask | null): void {
    const key = a ? keyOf(a) : "";
    if (key === this.key) return;
    for (const stop of this.timers.values()) stop();
    this.timers.clear(); this.slots = new Map();
    this.ask = a; this.key = key; this.last = null; this.kept = null;
    if (a) {
      for (const b of this.t.bridges) if (b.serves(a)) this.slots.set(b.by, { ...SLOT, ...this.remembered(b.by) });
      // (shown again after each: a bridge whose "no" is remembered is not asked, and then nobody else would say so)
      // (the laps are counted from the first question, or the second one would come a whole lap late)
      this.timer("start", QUIET_MS, () => { this.lap(false); this.timer("lap", LAP_MS, () => this.tick()); this.show(); });
      this.timer("lifi", QUIET_LIFI_MS, () => { void this.one("lifi"); this.show(); });
    }
    this.show();
  }
  /** The person's own choice of bridge; null = the best. It is let go when that bridge has no answer. */
  choose(by: By | null): void { this.pick = by; this.kept = null; this.show(); }
  /** A press came back with less, from another bridge than the one on the page, because that one failed on the chain or gave no
   *  answer: for this ask the page stays with the one that came back, or every next press would go the same way again. (One
   *  that answered with less itself needs no such rule: it is taken again as soon as it is the best.) */
  stay(now: Offer, was: Offer, failed: readonly By[]): void {
    if (now.by === was.by || !failed.includes(was.by) && this.slots.get(was.by)?.route !== was) return;
    this.kept = now.by; this.show();
  }
  /** Nothing is asked while the wallet is open. */
  pause(on: boolean): void { this.paused = on; if (!on) this.lap(false); }
  /** The page came back into view, or the person pressed "Try again". */
  again(forget: boolean): void {
    if (!this.ask) return;
    if (forget) for (const [by, s] of this.slots) { this.said.delete(`${by}|${this.key}`); this.slots.set(by, { ...s, no: null, fails: 0 }); }
    this.lap(true); if (forget) void this.one("lifi");
    this.show();
  }
  stop(): void { this.want(null); this.subs.clear(); }

  /** Asked afresh for the press of the button: the one shown first, then the others, best first; never one of `skip`. One
   *  that says no is followed by the next at once, and one that says nothing for a while is joined by the next. One that
   *  brings less than was shown (not `good`) is put aside, and all others on the page that promise more are asked at once
   *  (a list has no routes on the page: then all of them are). When nobody took it and one was only busy, that one is asked
   *  again, as long as `watch` says that the press still stands. */
  fresh(a: Ask, skip: readonly By[], good: (r: Route) => boolean = () => true, watch?: Watch): Promise<Route | readonly Refusal[]> {
    return this.round<Route>(a, skip, good, (b) => this.sure(b, a, true) as Promise<Route | Refusal>, watch);
  }
  /** A figure alone, in the same order: for the lines of a list. */
  glance(a: Ask, skip: readonly By[]): Promise<Offer | readonly Refusal[]> { return this.round<Offer>(a, skip, () => true, (b) => this.sure(b, a, false)); }
  private round<T extends Offer>(a: Ask, skip: readonly By[], good: (r: T) => boolean, one: (b: Bridge) => Promise<T | Refusal>, watch?: Watch): Promise<T | readonly Refusal[]> {
    const key = keyOf(a), mine = this.key === key, first = mine ? this.view.best?.by : undefined, page = mine ? this.view.routes : [];
    const line = [...new Set([...(first ? [first] : []), ...page.map((r) => r.by), ...ORDER])]
      .filter((by) => !skip.includes(by) && !(by === "lifi" && this.t.lifiLeft() <= 0))
      .map((by) => this.t.bridges.find((b) => b.by === by)).filter((b): b is Bridge => !!b && b.serves(a));
    return new Promise((done) => {
      const no = new Map<By, Refusal>(), less: T[] = [];
      let next = 0, open = 0, over = false, turn = 0, stop = () => {};
      const end = (x: T | readonly Refusal[]) => { if (over) return; over = true; stop(); done(x); };
      const last = () => {
        if (less.length) return end(ranked(a, less, this.t.worth)[0]);
        const busy = line.filter((b) => b.by !== "lifi" && no.get(b.by)?.why === "busy"), rest = PRESS_MS[turn++];
        if (!watch || !rest || !busy.length || !watch.still()) return end([...no.values()]);
        watch.busy();
        stop = this.t.later(rest, () => { if (watch.still()) busy.forEach(put); else end([...no.values()]); });
      };
      const go = () => {
        stop();
        const b = line[next++];
        if (!b) { if (!open) last(); return; }
        if (next < line.length && line[next].by !== "lifi") stop = this.t.later(SLOW_MS, go);
        put(b);
      };
      const put = (b: Bridge) => {
        open++;
        void one(b).then((x) => {
          open--;
          if (isOffer(x)) { if (!over) this.know(x); if (good(x)) return end(x); less.push(x); } else no.set(b.by, x);
          if (over) return;
          if (!less.length) { if (next < line.length) go(); else if (!open) last(); return; }
          stop();
          line.splice(next).filter((o) => (page.length ? page.some((r) => r.by === o.by && less.every((l) => r.out > l.out)) : o.by !== "lifi")).forEach(put);
          if (open) stop = this.t.later(SLOW_MS, last); else last();
        });
      };
      go();
    });
  }

  /** What a press was told, the page knows as well. */
  private know(r: Offer): void {
    const s = this.key === r.key ? this.slots.get(r.by) : undefined, now = this.t.now();
    if (s) { this.slots.set(r.by, { ...s, route: r, at: now, askedAt: now, no: null, fails: 0 }); this.show(); }
  }
  private remembered(by: By): Partial<Slot> {
    const m = this.said.get(`${by}|${this.key}`);
    return m && this.t.now() - m.at < NO_MS ? { no: m.no, noAt: m.at } : {};
  }
  private timer(name: string, ms: number, f: () => void): void {
    this.timers.get(name)?.();
    this.timers.set(name, this.t.later(ms, () => { this.timers.delete(name); f(); }));
  }
  private tick(): void {
    this.lap(false);
    this.timer("lap", LAP_MS, () => this.tick());
    this.show(); // (an old figure goes when its time is over)
  }
  private lap(now: boolean): void {
    if (!this.ask || this.paused || !this.t.visible()) return;
    for (const by of this.slots.keys()) {
      const s = this.slots.get(by)!, age = this.t.now() - s.askedAt, shown = this.view.best?.by === by;
      if (by === "own") { if (!s.route || age >= KEEP_MS / 2) void this.one(by); continue; }
      if (by === "lifi") {
        const alone = !this.view.routes.some((r) => r.by !== "lifi"), had = !!s.route || s.no?.why === "busy";
        if (alone ? had && age >= (now || s.no ? LIFI_MS : LIFI_ALONE_MS) : shown && age >= LIFI_MS) void this.one(by);
        continue;
      }
      if (now || age >= (by === "relay" && !shown ? RELAY_MS : LAP_MS - 50) || s.askedAt === -Infinity) void this.one(by);
    }
  }
  private async one(by: By): Promise<void> {
    const a = this.ask, key = this.key, b = this.t.bridges.find((x) => x.by === by), s = this.slots.get(by);
    if (!a || !b || !s || s.asking || this.paused || !this.t.visible()) return;
    if (s.no && s.no.why !== "busy" && !(s.no.why === "bad" && s.route) && this.t.now() - s.noAt < NO_MS) return;
    // (kept back for those who have no other route)
    if (by === "lifi" && this.t.lifiLeft() <= (this.view.routes.some((r) => r.by !== "lifi") ? 25 : 0)) { this.slots.set(by, { ...s, no: { by, why: "busy", key }, noAt: this.t.now() }); this.show(); return; }
    this.slots.set(by, { ...s, asking: true, askedAt: this.t.now() });
    this.show();
    const x = await (s.fails ? this.put(b, a, false) : this.sure(b, a, false));
    if (this.key !== key) return; // another ask by now
    const was = this.slots.get(by)!, now = this.t.now();
    if (isOffer(x)) this.slots.set(by, { ...was, route: x, at: now, no: null, fails: 0, asking: false });
    else {
      const busy = x.why === "busy";
      this.slots.set(by, { ...was, route: busy || x.why === "bad" ? was.route : null, no: x, noAt: now, fails: was.fails + 1, asking: false });
      if (busy && by !== "lifi") this.timer(`again-${by}`, AGAIN_MS[Math.min(was.fails, AGAIN_MS.length - 1)], () => void this.one(by));
    }
    this.show();
  }
  /** Across answers now and then with a way over that nobody can check from here (a trade on the arriving chain: one in 36 on
   *  2026-12-23, the next answer was fine): asked a second time before that counts. LI.FI's questions are too few for it. */
  private async sure(b: Bridge, a: Ask, sign: boolean): Promise<Offer | Refusal> {
    const x = await this.put(b, a, sign);
    return !isOffer(x) && x.why === "bad" && b.by !== "lifi" ? this.put(b, a, sign) : x;
  }
  /** One question to one bridge, for an answer to sign or for its figure alone. Whatever goes wrong with it is "busy"; an answer
   *  for another ask is no answer. */
  private async put(b: Bridge, a: Ask, sign: boolean): Promise<Offer | Refusal> {
    const key = keyOf(a);
    if (b.by === "lifi") this.t.lifiAsked();
    const said = await (sign || !b.look ? b.ask(a) : b.look(a)).catch((): Refusal => ({ by: b.by, why: "busy", key }));
    if (said.key !== key || said.by !== b.by) return { by: b.by, why: "bad", key };
    const x: Offer | Refusal = isOffer(said) && tooGood(a.from, a.coin, a.amount, a.to, a.get, said.out) ? { by: b.by, why: "bad", key, note: "an odd figure" } : said;
    if (isOffer(x)) this.said.delete(`${b.by}|${key}`);
    else if (x.why !== "busy") {
      this.said.set(`${b.by}|${key}`, { no: x, at: this.t.now() });
      if (this.said.size > 200) this.said.delete(this.said.keys().next().value!);
    }
    return x;
  }

  private show(): void {
    const a = this.ask, now = this.t.now(), all = [...this.slots.values()];
    if (!a) { this.set(EMPTY); return; }
    const young = all.filter((s) => s.route && now - s.at < KEEP_MS), alive = (young.length ? young : all.filter((s) => s.route?.by === "lifi" && now - s.at < KEEP_ALONE_MS)).map((s) => s.route!);
    const routes = ranked(a, alive, this.t.worth), top = routes[0] ?? null;
    const mine = routes.find((r) => r.by === this.kept) ?? routes.find((r) => r.by === this.pick), held = routes.find((r) => r.by === this.last);
    // (the shown one stays until another is really better: no flicker between two that are the same)
    const use = measure(a, routes, this.t.worth), best = mine ?? (held && top && scoreOf(a, held, use) >= scoreOf(a, top, use) * 0.9997 ? held : top);
    this.last = best?.by ?? null;
    const waiting = all.filter((s) => s.asking).length + (this.timers.has("start") ? 1 : 0) + (this.timers.has("lifi") && this.slots.has("lifi") && !this.slots.get("lifi")!.no ? 1 : 0);
    const no = all.filter((s) => s.no).map((s) => s.no!), limits = no.filter((x) => x.why === "large" && x.limit !== undefined && x.limit > 0n && x.limit < a.amount).map((x) => x.limit!); // (a limit above the amount explains nothing)
    const state: State = best ? "route" : !all.length ? "none" : waiting ? "asking" : no.some((x) => x.why === "busy") ? "busy" : no.some((x) => x.why === "large") ? "large" : no.some((x) => x.why === "small") ? "small" : "none";
    this.set({ state, key: this.key, best, routes, waiting, limit: state === "large" && limits.length ? limits.reduce((m, x) => (x > m ? x : m)) : null });
  }
  private set(v: View): void {
    const o = this.view;
    if (o.state === v.state && o.key === v.key && o.best === v.best && o.waiting === v.waiting && o.limit === v.limit && o.routes.length === v.routes.length && o.routes.every((r, i) => r === v.routes[i])) return;
    this.view = v;
    for (const f of [...this.subs]) f();
  }
}
