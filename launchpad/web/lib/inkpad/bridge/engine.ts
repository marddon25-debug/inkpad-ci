"use client";
// The bridge as the page uses it: one book of transfers, one set of quotes, one follower, one press of the button. Lives
// outside the components, so changing the page does not stop a transfer from being followed.
import { withBase } from "@/lib/basePath";
import { chainOf, coinOf, NATIVE } from "./chains";
import { isNo, notSent } from "./errors";
import { Follower } from "./follow";
import { sentOf } from "./list";
import { Runner } from "./many";
import { askJson, BRIDGES, lifiRest, statusUrl, type Answer } from "./net";
import { Purse } from "./purse";
import { Quotes, type Worth } from "./race";
import { press, type Outcome, type Stage } from "./send";
import { holding, settled, type Sent } from "./sent";
import type { Figures } from "./sign";
import { worth as dollars, type Prices } from "./show";
import { Book } from "./store";
import { keyOf, type Ask, type Offer } from "./types";
import * as wallet from "./wallet";

const here = typeof window !== "undefined";
const later = (ms: number, f: () => void): (() => void) => { const t = setTimeout(f, ms); return () => clearTimeout(t); };
export const visible = (): boolean => !here || document.visibilityState !== "hidden";
const id = (): string => (here && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

/** This tab, by a name that a reload keeps. */
const tab = (() => { let t = ""; return () => { if (!t) { try { t = sessionStorage.getItem("inklauncher:bridge:tab") ?? ""; if (!t) sessionStorage.setItem("inklauncher:bridge:tab", (t = id())); } catch { t = t || id(); } } return t; }; })();

/** Prices and gas as last read. The page fills them; the quotes are ranked by them. */
export const market: { prices: Prices; gas: Map<number, { price: bigint; at: number }> } = { prices: {}, gas: new Map() };
export async function readGas(chainId: number): Promise<bigint | null> {
  const m = market.gas.get(chainId);
  if (m && Date.now() - m.at < 15_000) return m.price;
  const price = await wallet.gasPrice(chainId);
  if (price !== null) market.gas.set(chainId, { price, at: Date.now() });
  return price ?? m?.price ?? null;
}
/** What a route takes in gas, in the chain's own coin; null = the price of gas is not known. */
export const gasOf = (a: Ask, r: Offer | null): bigint | null => { const c = chainOf(a.from), g = market.gas.get(a.from); return !c || !g ? null : r?.gas ? r.gas * g.price : r?.fuel ?? c.gasUnits * g.price; };
export function gasUsd(a: Ask, r: Offer | null): number | null {
  const c = chainOf(a.from), g = gasOf(a, r), one = c && (c.gas === "ETH" ? market.prices.ETH : market.prices[c.gas]);
  return g === null || !one ? null : (Number(g) / 1e18) * one;
}
const byDollars: Worth = { out: (a, out) => dollars(coinOf(a.to, a.get), out, market.prices), gas: gasUsd };

/** LI.FI answers one address 75 times in two hours. Counted here, over all tabs of this browser. */
const LIFI_KEY = "inklauncher:bridge:lifi", LIFI_MOST = 70, TWO_HOURS = 7_200_000;
let lifiHere: number[] = [];
function lifiTimes(): number[] {
  let l = lifiHere;
  try { const j: unknown = JSON.parse(localStorage.getItem(LIFI_KEY) ?? "[]"); if (Array.isArray(j) && j.length >= l.length) l = j.filter((x): x is number => typeof x === "number"); } catch { /* this tab's own count */ }
  const now = Date.now();
  return l.filter((t) => now - t < TWO_HOURS && t <= now);
}
const lifiLeft = (): number => (Date.now() < lifiRest.until ? 0 : LIFI_MOST - lifiTimes().length);
const lifiAsked = (): void => { lifiHere = [...lifiTimes(), Date.now()]; try { localStorage.setItem(LIFI_KEY, JSON.stringify(lifiHere)); } catch { /* counted in this tab */ } };

export const quotes = new Quotes({ bridges: BRIDGES, worth: byDollars, now: () => performance.now(), later, visible, lifiLeft, lifiAsked });
const shelf = (() => { try { return here ? window.localStorage : null; } catch { return null; } })();
export const book = new Book(shelf);

const status = async (s: Sent): Promise<Answer> => {
  if (s.by === "own" || !s.hash || (s.by === "relay" && !s.ref)) return { status: 0, body: null };
  return askJson(s.by === "across" ? statusUrl.across(s.from, s.hash) : s.by === "relay" ? statusUrl.relay(s.ref!) : statusUrl.lifi(s.from, s.to, s.hash), 8_000);
};
export const follower = new Follower(book, { ...wallet.eyes, now: () => Date.now(), status }, { later, visible });

/** The newest transfer this tab made that is not finished: what is shown again after a reload. */
export const mine = (): Sent | undefined => book.all().find((s) => s.tab === tab() && !s.group && !settled(s));

/** Whoever waits for a wallet's answer holds a lock of this name, which ends with the page: so another tab, and a copy of this
 *  one ("Duplicate tab" copies the tab's name as well), can see whether somebody still waits. */
const WAITING = "inklauncher:bridge:asking:";
/** What this page itself waits for. */
const waits = new Set<string>();
function waitFor(id: string, answer: Promise<void>): void {
  waits.add(id); void answer.then(() => waits.delete(id));
  try { void navigator.locks.request(WAITING + id, () => answer).catch(() => {}); } catch { /* a browser without locks */ }
}
/** Those that nobody waits for any more are looked for on the chain. */
async function adopt(): Promise<void> {
  let on: string[] | null = null;
  try { on = ((await navigator.locks.query()).held ?? []).map((l) => (l.name ?? "").slice(WAITING.length)); } catch { /* no locks */ }
  book.adopt(tab(), Date.now(), new Set([...waits, ...(on ?? [])]), !!on);
}

let users = 0, leave = (): void => {};
/** While a page of the bridge is open: transfers are followed, other tabs are heard, quotes come back with the page. */
export function open(): () => void {
  if (!here) return () => {};
  if (users++ === 0) {
    // (twice: just after a reload the page before may still be seen; then again and again: another tab may be closed while its
    // wallet is open)
    book.pull(); void adopt();
    const soon = setTimeout(() => void adopt(), 2_000), often = setInterval(() => { if (visible()) void adopt(); }, 60_000);
    const heard = (e: StorageEvent) => { if (!e.key || e.key.startsWith("inklauncher:bridge:")) book.pull(); };
    const back = () => { if (visible()) { book.pull(); void adopt(); follower.now(); quotes.again(false); } };
    window.addEventListener("storage", heard); document.addEventListener("visibilitychange", back); window.addEventListener("online", back); window.addEventListener("pageshow", back);
    follower.start();
    leave = () => { clearTimeout(soon); clearInterval(often); window.removeEventListener("storage", heard); document.removeEventListener("visibilitychange", back); window.removeEventListener("online", back); window.removeEventListener("pageshow", back); follower.stop(); };
  }
  return () => { if (--users === 0) leave(); };
}

/** Goes up when the person stops waiting: a press from before then may not open the wallet any more. */
let gone = 0;
export interface Press { key(): string | null; say(s: Stage): void; /** the person was told that the address is a contract, or not theirs, and ticked it */ agreed?: boolean; /** of a list: what is allowed at once for all that is still to be sent */ total?: bigint; list?: { group: string; row: number } }
/** One press for one transfer. Nothing is asked of the bridges while the wallet is open. */
export async function send(a: Ask, shown: Figures, p: Press): Promise<Outcome> {
  const mine = gone;
  let answered = (): void => {};
  const answer = new Promise<void>((r) => { answered = r; });
  quotes.pause(true);
  try {
    return await press(a, shown, {
      now: () => performance.now(), time: () => Date.now(), id, tab, key: p.key, say: p.say,
      ahead: (x) => { const v = quotes.get(); wallet.lookAhead(x, v.key === keyOf(x) ? v.best?.spender ?? null : null); },
      fresh: (x, skip, good, w) => quotes.fresh(x, skip, good, { ...w, still: () => gone === mine && w.still() }), allowance: wallet.mayTake, approve: (x, spender, ask) => wallet.approve(x, spender, p.total && p.total > x.amount ? p.total : x.amount, ask),
      trial: (x, r) => wallet.tryOut(x, r, p.agreed), open: wallet.openWallet, isNo, notSent,
      // (a list has a rule of its own: whoever it has paid, with whatever amount, is not paid by it again)
      held: (x) => { book.pull(); return gone !== mine || !!holding(book.all(), x) || !!p.list && !!sentOf(book.all(), p.list.group, x); },
      keep: (s) => { book.add(s); waitFor(s.id, answer); }, tell: (i, e) => { book.tell(i, e); },
    }, p.list ?? null);
  } finally { answered(); if (gone === mine) quotes.pause(false); follower.now(); }
}

export { NOBODY } from "./chains";
export const gasCoin = (chainId: number): string => wallet.heldKey(chainId, NATIVE);
/** What the wallet holds, and the list to several wallets: here, so that a run goes on while another part of the page is open. */
export const purse = new Purse(wallet.readHeld, () => performance.now());
const acting: { key: () => string | null } = { key: () => null };
/** The wallet the page stands on right now, for a list that is being sent. */
export const nowOwner = (f: () => string | null): void => { acting.key = f; };
export const runner = new Runner({
  all: book.all,
  // (a list has no one ask on the page: what may change under it is the connected wallet alone)
  send: (a, shown, p) => send(a, shown, { ...p, key: () => (acting.key()?.toLowerCase() === a.owner.toLowerCase() ? keyOf(a) : null) }),
});
/** The person does not wait for the wallet any longer, or left the card it was asked from: the page is free, a window that is
 *  not open yet stays shut, and the transfer (its id, when there is one) is looked for on the chain. An answer that comes
 *  after all still counts. */
export function leaveWallet(): string | null {
  gone++;
  const open = book.all().filter((s) => s.at === "asking" && waits.has(s.id));
  for (const s of open) book.tell(s.id, { t: "lost" });
  quotes.pause(false); follower.now();
  return open[0]?.id ?? null;
}

/** Dollar prices of the coins, from this site's own server. What it does not know stays unknown. */
const asked = new Map<string, number>();
const priceSubs = new Set<() => void>();
export const onPrices = (f: () => void): (() => void) => { priceSubs.add(f); return () => { priceSubs.delete(f); }; };
export const pricesNow = (): Prices => market.prices;
export async function readPrices(symbols: readonly string[]): Promise<void> {
  await Promise.all(symbols.map(async (sym) => {
    const age = Date.now() - (asked.get(sym) ?? 0);
    if (age < (market.prices[sym] ? 60_000 : 4_000)) return;
    asked.set(sym, Date.now());
    const { body } = await askJson(withBase(`/api/dev/price?symbol=${encodeURIComponent(sym)}`), 8_000), j = body as { usd?: unknown; live?: unknown } | null;
    // (a price that is only the server's rough guess is no price)
    if (typeof j?.usd !== "number" || !(j.usd > 0) || !j.live || j.usd === market.prices[sym]) return;
    market.prices = { ...market.prices, [sym]: j.usd };
    for (const f of [...priceSubs]) f();
  }));
}
