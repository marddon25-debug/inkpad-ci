// What the trade box shows and says: the amount behind the typed text, the fee lines, the words for every way a trade can end.
// Pure. Tested in scripts/inkpad-swap.test.mjs.
import type { FeePart } from "@/lib/tradeFees";
import { isPriceMoved } from "../liveQuote";
import { unitsOf } from "../spend";
import { isNotSeenYet } from "./receipt";
import { refusedByOwner } from "./refused";
import { isRefused } from "./sim";

/** What stands in the amount field. A preset ("Max") keeps its exact amount: the text has fewer digits than a balance. */
export interface Typed { text: string; exact?: bigint }
export const unitsTyped = (t: Typed, decimals: number): bigint => t.exact ?? unitsOf(t.text, decimals) ?? 0n;

/** An amount as the field shows it: at most `digits` places, never more than there is, no exponent, no zeros at the end. */
export function asTyped(units: bigint, decimals: number, digits = 8): string {
  const s = units.toString().padStart(decimals + 1, "0"), whole = s.slice(0, s.length - decimals), rest = decimals ? s.slice(-decimals) : "";
  // (a tiny amount keeps its first four figures, however far behind the point they stand)
  const first = rest.search(/[1-9]/), keep = whole === "0" && first >= 0 ? Math.max(digits, first + 4) : digits;
  const cut = rest.slice(0, keep).replace(/0+$/, "");
  return cut ? `${whole}.${cut}` : whole;
}

/** The fees that were measured, by whose they are: the site's own rate, the creator's and a launch's opening tax are known,
 *  what is left is the pool's (on a token launched here: the platform's 1%). The router takes the site's part first, so the
 *  parts multiply. `own` false: a token from elsewhere, whose creator's part nobody can tell from the pool's. */
export function feesOf(feesBps: number | null, siteBps: number, o: { creatorBps?: number; openingBps?: number; own?: boolean } = {}): FeePart[] | null {
  if (feesBps === null) return null;
  const site = Math.min(siteBps, feesBps), after = 1 - (1 - feesBps / 10_000) / (1 - site / 10_000);
  const all = Math.max(0, Math.round(after * 10_000)), opening = Math.min(o.openingBps ?? 0, all), creator = Math.min(o.creatorBps ?? 0, all - opening);
  return [{ label: "Creator tax", bps: creator }, { label: "Anti-snipe tax", bps: opening }, { label: "Site fee", bps: site }, { label: o.own === false ? "Pool and token" : "Pool fee", bps: all - opening - creator }];
}

/** What another amount brings, worked out from the last played one: for the tenth of a second until its own answer is in.
 *  A pool pays along a curve, and how far the last trade moved it gives that curve. Not from very far, and not for a pool
 *  that makes its price some other way. */
export function guessOf(last: { amount: bigint; out: bigint; impactBps: number | null } | null, amount: bigint): bigint | null {
  if (!last || last.impactBps === null || last.impactBps > 9_000 || amount <= 0n || last.amount <= 0n || amount > last.amount * 40n || last.amount > amount * 40n) return null;
  const x = Number(amount) / Number(last.amount), m = last.impactBps / 10_000, depth = m / (1 - m);
  return (last.out * BigInt(Math.round(((x * (1 + depth)) / (1 + depth * x)) * 1e9))) / 1_000_000_000n;
}

/** How a trade ended when it did not go through, or nobody knows yet. `stays`: it is written under the button as well, for
 *  a visitor who is still in the wallet's app. */
export interface Said { kind: "info" | "err"; text: string; stays: boolean; hash?: string; /** where to look at it, when that is not Ink */ url?: string; /** the figure is read again */ again?: boolean; /** the way has changed: a curve that closed */ gone?: boolean; /** a part of it went out, or may have: it is told in any case */ sent?: boolean }

export { refusedByOwner };

const ASIDE = "Your ETH is set aside for the next buy. You can collect it in the trade box.";
export function saidOf(e: unknown, side: "buy" | "sell", coin = "ETH"): Said | null {
  const x = (e ?? {}) as { name?: string; out?: readonly string[]; step?: string }, out = x.out ?? [], open = isNotSeenYet(e) || x.name === "MaybeSent";
  const said = endOf(e, side, coin, out.length > 0), wrapped = out.includes("wrap") && !open && !(x.name === "TurnedBack" && x.step === "wrap");
  if (wrapped) return { ...(said ?? { kind: "info" as const }), stays: true, sent: true, text: said ? `${said.text} ${ASIDE}` : ASIDE };
  return said && (out.length || open) ? { ...said, sent: true } : said;
}
/** `part`: a step before the trade went out. */
function endOf(e: unknown, side: "buy" | "sell", coin: string, part: boolean): Said | null {
  const x = (e ?? {}) as { name?: string; message?: string; shortMessage?: string; hash?: string; step?: string; loss?: unknown };
  const done = side === "buy" ? "bought" : "sold", press = side === "buy" ? "Buy" : "Sell", nothing = `Nothing was ${part ? done : "sent"}.`;
  if (x.name === "Stopped") return null;
  if (x.name === "TooDear") return { kind: "err", stays: true, text: `This buy would lose too much, so it was stopped. ${nothing}` };
  if (x.name === "LookFirst" && x.loss) return { kind: "info", stays: true, text: `This ${side === "buy" ? "buy" : "sale"} would lose a lot, so nothing was ${part ? done : "sent"} yet. Look at what you get, then press ${press} anyway.` };
  if (x.name === "LookFirst") return { kind: "info", stays: true, text: `This ${side === "buy" ? "buy" : "sale"} moves the price a lot, so nothing was sent yet. Check what you get, then press ${press} again.` };
  if (isPriceMoved(e) || (isRefused(e) && e.why === "slipped")) return { kind: "info", stays: true, again: true, text: `The price moved, so nothing was ${done}. Check the new amount, then press ${press} again.` };
  if (isRefused(e)) {
    if (e.why === "gone") return { kind: "info", stays: true, again: true, gone: true, text: `This token has just left its curve and trades in its pool now. Check the new amount, then press ${press} again.` };
    const text = e.why === "empty" ? (side === "sell" ? `The pool does not hold enough ${coin} for that many. Sell less.` : "The pool does not hold enough for this amount. Buy less.")
      : e.why === "limit" || e.why === "short" || e.why === "nothing" || e.why === "soon" || e.why === "elsewhere" ? e.message : `This trade would not go through right now, so nothing was ${part ? done : "sent"}.`;
    return { kind: "err", stays: true, text };
  }
  if (x.step && isNotSeenYet(e)) return { kind: "info", stays: true, text: `The step before the trade was sent, but Ink has not confirmed it yet. Nothing was ${done}.`, hash: x.hash };
  if (x.step && x.name === "TurnedBack") return { kind: "err", stays: true, text: `The step before the trade was turned back on Ink. Nothing was ${done}, only the network fee was spent.`, hash: x.hash };
  if (isNotSeenYet(e) || x.name === "MaybeSent") return { kind: "info", stays: true, text: x.message ?? "", hash: x.hash };
  if (x.name === "TurnedBack") return { kind: "err", stays: true, text: x.message ?? "", hash: x.hash };
  if (refusedByOwner(e)) return { kind: "info", stays: false, text: `Cancelled in your wallet. ${nothing}` };
  const all = `${x.shortMessage ?? ""} ${x.message ?? ""}`;
  if (/insufficient funds|exceeds the balance/i.test(all)) return { kind: "err", stays: true, text: `Not enough ETH on Ink for this and the network fee.` };
  if (x.name === "ConnectorNotConnectedError" || /connector not connected|connect a wallet|wallet.*disconnected/i.test(all)) return { kind: "err", stays: true, text: "Your wallet is not connected any more. Connect it again." };
  if (x.name === "TimeoutError" || /failed to fetch|load failed|networkerror|http request failed|timed out|aborted/i.test(all)) return { kind: "err", stays: true, text: `Ink could not be reached just now. ${nothing} Try again.` };
  const first = (x.shortMessage || x.message || "The trade did not go through.").split("\n")[0].trim();
  return { kind: "err", stays: true, text: first.length > 180 ? `${first.slice(0, 177)}…` : first };
}

/** Why there is no figure. */
export function noFigure(e: unknown, side: "buy" | "sell", coin = "ETH"): string {
  if (isRefused(e)) return e.why === "gone" ? "The curve has just sold out. Reading its pool." : e.why === "slipped" || e.why === "refused" ? "This amount cannot be traded right now." : saidOf(e, side, coin)!.text;
  const m = (e as { message?: string } | null)?.message ?? "";
  return /cannot be traded here|not switched on/.test(m) ? m : "The price could not be read just now. Trying again.";
}
