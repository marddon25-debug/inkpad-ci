// "Several wallets": a pasted list becomes exact amounts, or one plain reason why not, with the number of the line. Nothing
// is guessed and no line is left out in silence. Tested in scripts/inkpad-bridge.test.mjs.
import { isAddress } from "viem";
import { plainNumber, type Comma } from "../typing";
import type { Addr } from "./chains";
import { sameAddr } from "./chains";
import { free, paidOut, type Sent } from "./sent";
import type { Ask } from "./types";
import type { Person } from "./wallet";

/** Why nothing may be sent to an address, in a few words (the site's own list gives its reasons at length). */
export const whyNever = (reason: string): string => (/burn/i.test(reason) ? "nothing sent there comes back." : /hacked/i.test(reason) ? "this wallet was reported stolen." : "thieves empty this wallet at once.");

export const LIST_MAX = 20;
export interface Row { line: number; recipient: Addr; amount: bigint }
export interface List { rows: readonly Row[]; total: bigint; problem: string | null }

/** The ways an amount is written: 0.5 / 1250,75 / 1,250,000.75 / 1.250.000,75 */
const WRITTEN = /^(\d*[.,]?\d*|[1-9]\d{0,2}(,\d{3})+(\.\d*)?|[1-9]\d{0,2}(\.\d{3})+,\d*)$/;
/** An amount as people write it. A lone comma before three digits can be read two ways (1,250), and then it is asked for, not
 *  guessed. null = not a number above zero, or finer than the coin. */
export function listAmount(text: string, decimals: number, comma: Comma): bigint | null | "which" {
  const t = text.trim();
  if (!/^[\d.,\u0660-\u0669\u06F0-\u06F9\u066B\u066C]+$/.test(t) || (/^[\d.,]+$/.test(t) && !WRITTEN.test(t))) return null;
  if (/^[1-9]\d{0,2},\d{3}$/.test(t)) return "which";
  const s = plainNumber(t, comma, true), m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m || (m[2]?.length ?? 0) > decimals) return null;
  const v = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0") || "0");
  return v > 0n ? v : null;
}

/** One wallet per line, then its amount ("0x... 0.5", also with a comma, a semicolon, a tab or the coin's name), or only the
 *  wallet when everyone gets the same (`each`). `never`: an address nothing may be sent to, with the reason. */
export function readList(text: string, coin: { symbol: string; decimals: number }, each: bigint | null, comma: Comma, never: (address: string) => string | null): List {
  const rows: Row[] = [], seen = new Map<string, number>();
  const no = (line: number, why: string): List => ({ rows: [], total: 0n, problem: `Line ${line}: ${why}` });
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const l = raw.trim(), n = i + 1;
    if (!l) continue;
    const m = /^(0x[0-9a-zA-Z]*)(.*)$/.exec(l);
    if (!m || !/^0x[0-9a-fA-F]{40}$/.test(m[1])) return no(n, "that is not a wallet address.");
    if (!isAddress(m[1], { strict: true })) return no(n, "this address has a typo.");
    const bad = never(m[1]);
    if (bad) return no(n, bad);
    const twice = seen.get(m[1].toLowerCase());
    if (twice) return no(n, `this wallet is on line ${twice} already.`);
    seen.set(m[1].toLowerCase(), n);
    let rest = m[2].replace(/^[\s,;:=]+/, "").trim();
    if (rest.toLowerCase().endsWith(coin.symbol.toLowerCase())) rest = rest.slice(0, -coin.symbol.length).trim();
    if (!rest && each === null) return no(n, "the amount is missing.");
    const amount = rest ? listAmount(rest, coin.decimals, comma) : each;
    if (amount === "which") return no(n, "use a dot for the decimals.");
    if (!amount) return no(n, "that is not an amount.");
    rows.push({ line: n, recipient: m[1] as Addr, amount });
  }
  if (rows.length > LIST_MAX) return { rows: [], total: 0n, problem: `Up to ${LIST_MAX} wallets at once. This list has ${rows.length}.` };
  return { rows, total: rows.reduce((s, r) => s + r.amount, 0n), problem: null };
}

export interface Seen { line: number; look: { state: "none" | "asking" | "unread" } | ({ state: "read" } & Omit<Person, "blank">) }
const lines = (l: readonly Seen[]) => (l.length === 1 ? `Line ${l[0].line}` : `Lines ${l.slice(0, -1).map((x) => x.line).join(", ")} and ${l[l.length - 1].line}`);
/** Who stands at the addresses, as the chain says: the first line that must not be paid, and what has to be ticked before the
 *  others are. */
export function readLooks(seen: readonly Seen[], chain: string): { looking: boolean; stop: string | null; mind: string | null } {
  const bad = seen.find(({ look: l }) => l.state === "read" && (l.stop || (l.contract && l.mind))), is = (f: (l: Seen["look"]) => boolean) => seen.filter((x) => f(x.look));
  const made = is((l) => l.state === "read" && l.contract), code = is((l) => l.state === "read" && !l.contract && !!l.mind), unread = is((l) => l.state === "unread"), many = made.length > 1;
  const mind = [
    made.length ? `${lines(made)}: ${many ? "contracts" : "a contract"} on ${chain}, not ${many ? "wallets" : "a wallet"}. Coins sent there can be lost.` : "",
    code.length ? `${lines(code)}: runs code we do not know.` : "", unread.length ? `${lines(unread)}: ${chain} did not answer. Check it yourself.` : "",
  ].filter(Boolean).join(" ");
  return { looking: is((l) => l.state === "asking").length > 0, stop: bad?.look.state === "read" ? `Line ${bad.line}: ${bad.look.stop ?? "a coin's contract, not a wallet."}` : null, mind: mind || null };
}

/** A wallet this list has paid, but not as its line says now: another amount, another coin, network or sender, or on another
 *  day. A new list may have been put over the old one; which of the two it is, only the person knows. Said only of money that
 *  is gone: one that is still being looked for, was not sent or comes back keeps its own word. */
export const paidBefore = (s: Sent | undefined, p: Pick<Ask, "from" | "coin" | "to" | "get" | "owner">, r: Pick<Row, "amount">, now: number): boolean =>
  !!s && (s.at === "arrived" || s.at === "crossing" || paidOut(s)) && (now - s.askedAt > 43_200_000 || s.amount !== String(r.amount)
    || s.from !== p.from || s.to !== p.to || !sameAddr(s.coin, p.coin) || !sameAddr(s.get, p.get) || !sameAddr(s.owner, p.owner));

/** What became of a row: the newest transfer of this list to this wallet that is not free to be made again. A wallet is in a
 *  list once, so it is paid once, whatever amount its line says by now, and from whatever account, network or coin the rest is
 *  paid; a second payment takes a new list. Looked up by the wallet, not by the place, so a list that was corrected half way
 *  does not pay anybody twice. */
export const sentOf = (all: readonly Sent[], group: string, r: Pick<Row, "recipient">): Sent | undefined => all.find((s) => s.group === group && !free(s) && sameAddr(s.recipient, r.recipient));
