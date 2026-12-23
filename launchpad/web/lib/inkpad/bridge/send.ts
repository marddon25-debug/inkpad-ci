// One press of the button, from the fresh question to the wallet's answer. The rules are in sign.ts and sent.ts; this walks
// them. Everything that touches a wallet, a node or the browser's storage is handed in (wallet.ts does the real work), so
// the tests can break each part of it on its own.
import type { Addr } from "./chains";
import { line } from "./errors";
import { IDLE, isWorse, shownOf, step, toSign, type Figures } from "./sign";
import type { Event, Sent } from "./sent";
import { isRoute, keyOf, type Ask, type By, type Hex, type Refusal, type Route, type Why } from "./types";

/** What a dry run on the chain the money leaves from said. "reverts" and "late" are the route's fault, the others are not. */
export type Trial =
  | { ok: true; gas: bigint | null; block: bigint | null; nonce: number | null; before: bigint | null }
  | { ok: false; why: "reverts" | "late" | "poor" | "unread" | "nobody" };
export type Stage = "quote" | "approve" | "check" | "wallet";

export interface Hands {
  /** the browser's running clock, and the time of day (for the record only) */
  now(): number; time(): number;
  id(): string; tab(): string;
  /** the ask the page stands on at this moment, the connected wallet in it */
  key(): string | null;
  /** `good`: brings what was shown. One that does not is taken only when no other on the page does. */
  fresh(a: Ask, skip: readonly By[], good: (r: Route) => boolean): Promise<Route | readonly Refusal[]>;
  /** the press has begun: what will be needed whatever the bridge answers can be asked for already */
  ahead?(a: Ask): void;
  /** what the spender may take today; null = it did not read */
  allowance(a: Ask, spender: Addr): Promise<bigint | null>;
  /** asks the wallet for an approval of exactly the amount and waits until the chain has it */
  approve(a: Ask, spender: Addr): Promise<void>;
  trial(a: Ask, r: Route): Promise<Trial>;
  /** looked at in the last moment (a wallet that sleeps can take a minute to say who it is): the person gave this press up, or
   *  the same transfer is on its way already, from another tab too */
  held?(a: Ask): boolean;
  /** opens the wallet; `opened` is called just before, when nothing can stop it any more */
  open(a: Ask, r: Route, gas: bigint | null, opened: () => void): Promise<Hex>;
  /** the wallet's clear no; and an error that came before anything could be sent */
  isNo(e: unknown): boolean; notSent(e: unknown): boolean;
  keep(s: Sent): void; tell(id: string, e: Event): void;
  say(s: Stage): void;
}

export type Outcome =
  | { k: "sent"; id: string; hash: Hex }
  /** the wallet gave no clear answer: it is looked for on the chain */
  | { k: "lost"; id: string }
  /** less arrives, or less is promised, than was shown: the new figures, one more press */
  | { k: "worse"; route: Route }
  | { k: "approved" }
  | { k: "refused" }
  /** amount, coin, wallet or recipient changed on the way: nothing was asked of the wallet */
  | { k: "changed" }
  | { k: "poor" }
  /** given up, or on its way already: nothing was asked of the wallet */
  | { k: "held" }
  /** the money would go to the sender's own address, a contract here and perhaps nobody's there */
  | { k: "nobody" }
  | { k: "none"; why: Why }
  /** the wallet is on another network or account; its own words */
  | { k: "wallet"; note: string };

/** Why nobody would take it, from all their answers: one that is only busy may take it in a moment. */
export const whyOf = (no: readonly Refusal[]): Why => (["busy", "large", "small"] as const).find((w) => no.some((x) => x.why === w)) ?? "none";

export async function press(a: Ask, shown: Figures, h: Hands, list: { group: string; row: number } | null = null): Promise<Outcome> {
  const key = keyOf(a), moved = () => h.key() !== key;
  let s = step(IDLE, { t: "press", key, shown: shownOf(a, shown) }), last: Extract<Trial, { ok: true }> | null = null;
  for (;;) {
    if (moved()) return { k: "changed" };
    const r = s.route;
    if (s.at === "fresh") {
      h.say("quote");
      if (!s.tried.length) h.ahead?.(a);
      const was = s, x = await h.fresh(a, s.tried, (r) => !isWorse(r, was.shown));
      // (one that failed on the chain is an answer: then it is not "nobody answered", whatever the others are)
      s = isOne(x) ? step(s, { t: "route", route: x, now: h.now() }) : step(s, { t: "nothing", why: s.tried.length ? "none" : whyOf(x) });
      if (s === was) s = step(s, { t: "nothing", why: "none" }); // (an answer that is not for this ask)
    } else if (s.at === "allow" && r?.spender) {
      const has = await h.allowance(a, r.spender);
      if (has === null) return { k: "none", why: "busy" };
      if (has >= a.amount) { s = step(s, { t: "allowed" }); continue; }
      if (moved()) return { k: "changed" };
      h.say("approve");
      try { await h.approve(a, r.spender); } catch (e) { return h.isNo(e) ? { k: "refused" } : { k: "wallet", note: line(e) }; }
      return { k: "approved" };
    } else if (s.at === "trial" && r) {
      h.say("check");
      const t = await h.trial(a, r);
      if (t.ok) { last = t; s = step(s, { t: "passed", now: h.now() }); }
      else if (t.why === "poor" || t.why === "nobody") return { k: t.why };
      else if (t.why === "unread") return { k: "none", why: "busy" };
      else s = step(s, { t: "failed", why: t.why });
    } else if (s.at === "wallet") {
      const go = toSign(s, key, h.now());
      if (!go || moved()) return { k: "changed" };
      const id = h.id(), rec = record(a, go, last, { id, tab: h.tab(), now: h.time() }, list);
      let opened = false, held = false;
      h.say("wallet");
      try {
        const hash = await h.open(a, go, last?.gas ?? null, () => {
          if (h.held?.(a)) { held = true; throw new Error("Already on its way."); }
          opened = true; h.keep(rec);
        });
        h.tell(id, { t: "hash", hash, now: h.time() });
        return { k: "sent", id, hash };
      } catch (e) {
        if (held) return { k: "held" };
        if (!opened) return h.isNo(e) ? { k: "refused" } : { k: "wallet", note: line(e) };
        if (h.isNo(e) || h.notSent(e)) { h.tell(id, { t: "refused", now: h.time() }); return h.isNo(e) ? { k: "refused" } : { k: "wallet", note: line(e) }; }
        h.tell(id, { t: "lost" });
        return { k: "lost", id };
      }
    } else if (s.at === "worse" && r) return { k: "worse", route: r };
    else return { k: "none", why: (["busy", "large", "small", "bad"] as Why[]).includes(s.why as Why) ? (s.why as Why) : "none" };
  }
}
const isOne = (x: Route | readonly Refusal[]): x is Route => !Array.isArray(x) && isRoute(x as Route);

/** The transfer as it is written down before the wallet opens. */
export function record(a: Ask, r: Route, t: Extract<Trial, { ok: true }> | null, by: { id: string; tab: string; now: number }, list: { group: string; row: number } | null): Sent {
  return {
    id: by.id, tab: by.tab, at: "asking", rev: 0, owner: a.owner, recipient: a.recipient, from: a.from, coin: a.coin, to: a.to, get: a.get,
    amount: String(a.amount), out: String(r.out), least: String(r.least), by: r.by, via: r.via, seconds: r.seconds, target: r.tx.to, ref: r.ref, mark: r.mark,
    nonce: t?.nonce ?? null, block: t?.block === null || t?.block === undefined ? null : String(t.block), before: t?.before === null || t?.before === undefined ? null : String(t.before),
    askedAt: by.now, sentAt: null, minedAt: null, endedAt: null, hash: null, seen: false, paid: false, fill: null, odd: false, refund: null, absent: false,
    group: list?.group ?? null, row: list?.row ?? null,
  };
}
