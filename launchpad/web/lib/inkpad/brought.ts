// Money sent from another chain for a token here: what is known of it, and what is said about it. Until it is known how a
// payment ended the page offers no second one, and a reload does not forget it. It is kept from the moment the wallet is asked:
// a wallet that answers with an error, or that takes the page's place on a phone, may have paid all the same.
// Pure but for the browser's storage; tested in scripts/inkpad-brought.test.mjs.
export type Fill = "waiting" | "pending" | "success" | "failure" | "refund" | "unknown";
export interface Paid { request: string; hash: string; chain: string; chainId: number; coin: string; token: string; symbol: string; who: string; /** when it was sent, in ms */ at: number; /** the wallet was asked, and nobody knows yet whether it paid */ unsure?: boolean }

export const ended = (s: Fill | null): boolean => s === "success" || s === "failure" || s === "refund";
/** It takes a second or two. One that takes longer is asked after less and less often. */
export const nextLook = (age: number): number => (age < 45_000 ? 1_500 : age < 300_000 ? 5_000 : 20_000);
/** So long without a word, and the payment no longer holds the button; and so long it is remembered. */
export const LATE_MS = 600_000, KEEP_MS = 86_400_000;
/** The same for one that nobody has seen: Relay sees a payment within seconds. */
export const UNSURE_MS = 60_000, UNSEEN_MS = 900_000;
/** No other payment is offered yet. */
export const holding = (p: Paid | null, now: number): boolean => !!p && now - p.at < (p.unsure ? UNSURE_MS : LATE_MS);
/** Relay has seen the money (`hash`: the payment as Relay names it): it was made. */
export const nowSure = (p: Paid, s: string, hash?: string): Paid => (p.unsure && (hash || !/^(waiting|unknown|failure|)$/.test(s)) ? { ...p, unsure: undefined, hash: hash ?? "" } : p);

const MAYBE = (p: Paid): string => `Your wallet may have paid on ${p.chain}. Look at your ${p.coin} there before you pay again.`;
export function paidLine(p: Paid, now: number): string {
  const age = now - p.at;
  if (p.unsure) return age < UNSURE_MS ? `Looking for your payment on ${p.chain}…` : MAYBE(p);
  if (age < 60_000) return `Paid on ${p.chain}. Buying $${p.symbol} on Ink…`;
  if (age < LATE_MS) return `Paid on ${p.chain}, not bought yet. It can take a few minutes. Do not pay again.`;
  return `Paid on ${p.chain} and nothing heard since. Look at your $${p.symbol} here and at your ${p.coin} on ${p.chain} before you pay again: a payment that could not be used is sent back.`;
}

/** The ETH for the network fee of a sale is kept like a token of this name. */
export const FOR_GAS = "gas";
/** The words beside "Bring ETH" once it is no longer held. */
export const gasLine = (p: Paid, now: number): string | null => (holding(p, now) ? null : p.unsure ? MAYBE(p) : `Sent from ${p.chain} and nothing heard since. Look at your ${p.coin} there before you send it again.`);

const HEX = /^0x[0-9a-fA-F]+$/;
const isPaid = (x: unknown): x is Paid => { const p = x as Paid | null; return !!p && typeof p === "object" && HEX.test(p.request) && typeof p.at === "number" && [p.hash, p.chain, p.coin, p.token, p.symbol, p.who].every((s) => typeof s === "string") && typeof p.chainId === "number"; };
export function paidList(text: string | null, now: number): Paid[] {
  try { const l = JSON.parse(text || "[]") as unknown; return Array.isArray(l) ? l.filter((x): x is Paid => isPaid(x) && now - x.at < (x.unsure ? UNSEEN_MS : KEEP_MS) && x.at <= now + 60_000) : []; } catch { return []; }
}
export const paidFor = (list: readonly Paid[], token: string, who: string): Paid | null => list.filter((p) => p.token.toLowerCase() === token.toLowerCase() && p.who.toLowerCase() === who.toLowerCase()).at(-1) ?? null;

const KEY = "ink.paid";
export const keptPaid = (): Paid[] => { try { return paidList(localStorage.getItem(KEY), Date.now()); } catch { return []; } };
const write = (l: Paid[]) => { try { localStorage.setItem(KEY, JSON.stringify(l.slice(-8))); } catch { /* a private window: it is followed while the page is open */ } };
export const keepPaid = (p: Paid): void => write([...keptPaid().filter((x) => x.request !== p.request), p]);
export const forgetPaid = (request: string): void => write(keptPaid().filter((p) => p.request !== request));
