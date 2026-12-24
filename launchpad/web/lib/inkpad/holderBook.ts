// Who holds a token and what each of them made of it, for the Bundler's data. It is worked out from two things the site reads
// anyway: the balances (app/api/ink-token/[address]/holders) and the token's list of trades, oldest first. Everything is in
// the coin the token trades against and at average cost: a buy adds what it cost, a sale has gained what it brought above the
// average cost of what was sold. What a wallet got another way than by buying has no known cost, and none is guessed.
// Pure: tested in scripts/inkpad-holders.test.mjs.
import { inkRow } from "./bundleBook";

export const INK_SUPPLY = 1_000_000_000;
/** As much of a balance is rounding. */
const slack = (tokens: number): number => 0.001 + tokens * 1e-6;

export interface TapeRow { time: number; side: string; baseAmount: number; tokenAmount: number; trader?: string | null }

/** One wallet's trades, added up. */
export interface InkBook {
  buys: number; sells: number;
  /** what all it bought cost, what all it sold brought */
  paid: number; got: number;
  /** in tokens */
  bought: number; sold: number;
  /** of the tokens it bought, those it has not sold, and what they cost */
  left: number; cost: number;
  /** gained by its sales so far */
  made: number;
  /** its first trade, its last one, and since when it has held (unix seconds) */
  first: number; last: number; since: number;
  /** how often it bought again after it had sold (nearly) all it had */
  back: number;
  /** the most it had since then, and whether it is out */
  peak: number; out: boolean;
}

/** What each wallet (lower case) did. `bundle`: those that trade through the Bundler, whose own 1% counts as well. */
export function inkBooks(trades: readonly TapeRow[], bundle: ReadonlySet<string> | "all"): Map<string, InkBook> {
  const books = new Map<string, InkBook>();
  for (const t of trades) {
    const who = (t.trader ?? "").toLowerCase();
    if (!who) continue;
    const { quote, tokens } = bundle === "all" || bundle.has(who) ? inkRow(t) : { quote: Number(t.baseAmount) || 0, tokens: Number(t.tokenAmount) || 0 };
    if (!(tokens > 0)) continue;
    let b = books.get(who);
    if (!b) books.set(who, (b = { buys: 0, sells: 0, paid: 0, got: 0, bought: 0, sold: 0, left: 0, cost: 0, made: 0, first: t.time, last: t.time, since: 0, back: 0, peak: 0, out: false }));
    b.last = t.time;
    if (t.side === "buy") {
      if (b.out) b.back++;
      if (b.out || !b.left) { b.since = t.time; b.peak = 0; b.out = false; }
      b.buys++; b.paid += quote; b.bought += tokens; b.left += tokens; b.cost += quote;
      b.peak = Math.max(b.peak, b.left);
    } else {
      b.sells++; b.got += quote; b.sold += tokens;
      const part = Math.min(tokens, b.left), cost = b.left > 0 ? (b.cost * part) / b.left : 0;
      b.made += quote * (part / tokens) - cost;
      b.cost -= cost; b.left -= part;
      if (b.left <= slack(b.bought)) { b.left = 0; b.cost = 0; }
      if (b.peak > 0 && b.left <= b.peak * 0.05) b.out = true;
    }
  }
  return books;
}

export interface InkHolder {
  address: string;
  /** tokens it has now; null: that did not read */
  held: number | null;
  book: InkBook | null;
  /** it has more than its trades left it (some was sent to it), or less than that (it sent some on) */
  extra: boolean; sent: boolean;
  /** what a token of those it bought cost, on average */
  entry: number | null;
  /** what its tokens would bring at the present price */
  worth: number | null;
  /** gained on what it still has, gained in all, and that in percent of what it paid. Null: nobody can tell. */
  open: number | null; total: number | null; pct: number | null;
}

/** `price`: of one token now, 0 = not known. Tokens that were sent on took their gain or loss along: what the wallet made is
 *  unknown then. Tokens that were sent to it are left out of the sum. */
export function inkHolder(address: string, held: number | null, book: InkBook | null, price: number): InkHolder {
  const over = book && held !== null ? held - (book.bought - book.sold) : held ?? 0, room = slack(book?.bought ?? 0);
  const extra = over > room, sent = over < -room;
  const worth = held === null ? null : held === 0 ? 0 : price > 0 ? held * price : null;
  let open: number | null = null;
  if (book && held !== null && !sent) {
    const keep = Math.min(held, book.left);
    open = !(keep > 0) ? 0 : price > 0 ? keep * price - (book.cost * keep) / book.left : null;
  }
  const total = open === null || !book?.buys ? null : book.made + open;
  return { address, held, book, extra, sent, worth, open, total, entry: book && book.bought > 0 ? book.paid / book.bought : null, pct: total !== null && book!.paid > 0 ? (total / book!.paid) * 100 : null };
}

/** The balances as the chain had them after the token's first `n` trades. `cut`: the list has only the largest. */
export interface InkHeld { rows: readonly (readonly [address: string, tokens: number])[]; n: number; count: number; cut?: boolean }

/** Everybody who has some of the token or ever traded it. What was traded since the balances were read is added to them. */
export function inkCrowd(read: InkHeld, trades: readonly TapeRow[], books: ReadonlyMap<string, InkBook>, price: number): InkHolder[] {
  const held = new Map(read.rows.map(([a, n]) => [a.toLowerCase(), n]));
  for (const t of trades.slice(read.n)) {
    const who = (t.trader ?? "").toLowerCase(), tokens = Number(t.tokenAmount) || 0;
    // (whoever is not on a list of the largest alone has some that nobody read)
    if (!who || (read.cut && !held.has(who))) continue;
    const n = (held.get(who) ?? 0) + (t.side === "buy" ? tokens : -tokens);
    held.set(who, n > slack(tokens) ? n : 0);
  }
  const list = [...held].map(([a, n]) => inkHolder(a, n, books.get(a) ?? null, price));
  for (const [a, b] of books) if (!held.has(a)) list.push(inkHolder(a, read.cut ? null : 0, b, price));
  return list.sort((a, b) => (b.held ?? 0) - (a.held ?? 0));
}
/** 1: it gained, -1: it lost, 0: neither, or nobody can tell. (what is below the ninth digit is rounding) */
export const inkWon = (h: InkHolder): 1 | 0 | -1 => (h.total === null || Math.abs(h.total) < 1e-9 ? 0 : h.total > 0 ? 1 : -1);
export const inkHas = (h: InkHolder): boolean => (h.held ?? 0) > 0;
/** It bought some and has nothing of it any more. */
export const inkLeft = (h: InkHolder): boolean => h.held === 0 && !!h.book?.buys;

export interface InkSums {
  paid: number; got: number; worth: number;
  /** gained by sales, on what is still held, and both; over the `known` wallets, of which `up` gained */
  made: number; open: number; total: number; pct: number | null; known: number; up: number;
  /** wallets that bought, but whose gain nobody can tell */
  unsure: number;
  /** for how long they have held, the middle one of them, in seconds; null with none */
  since: number | null;
}
/** A group's figures. */
export function inkSums(list: readonly InkHolder[], now: number): InkSums {
  const s: InkSums = { paid: 0, got: 0, worth: 0, made: 0, open: 0, total: 0, pct: null, known: 0, up: 0, unsure: 0, since: null };
  let put = 0;
  const held: number[] = [];
  for (const h of list) {
    s.paid += h.book?.paid ?? 0; s.got += h.book?.got ?? 0; s.worth += h.worth ?? 0;
    if (inkHas(h) && h.book?.since) held.push(Math.max(0, now - h.book.since));
    if (h.total === null) { if (h.book) s.unsure++; continue; }
    s.known++; s.made += h.book!.made; s.open += h.open!; s.total += h.total; put += h.book!.paid;
    if (inkWon(h) > 0) s.up++;
  }
  held.sort((a, b) => a - b);
  s.since = held.length ? held[Math.floor((held.length - 1) / 2)] : null;
  s.pct = put > 0 ? (s.total / put) * 100 : null;
  return s;
}

/** How many there are and what the largest have, in percent of the supply. */
export function inkSpread(list: readonly InkHolder[], read: InkHeld, now: number): { holders: number; fresh: number; left: number; back: number; top10: number; top50: number } {
  const has = list.filter(inkHas), share = (n: number) => (has.slice(0, n).reduce((a, h) => a + h.held!, 0) / INK_SUPPLY) * 100;
  return {
    holders: read.cut ? Math.max(read.count, has.length) : has.length, left: list.filter(inkLeft).length, back: has.filter((h) => h.book?.back).length,
    fresh: has.filter((h) => h.book?.buys && h.book.first >= now - 86_400).length, top10: share(10), top50: share(50),
  };
}

/** The lists there are, and what each has in which order. */
export type InkRank = "largest" | "winners" | "losers" | "newest" | "longest" | "left";
export function inkRanked(list: readonly InkHolder[], by: InkRank): InkHolder[] {
  const of = (keep: (h: InkHolder) => boolean, worth: (h: InkHolder) => number) => list.filter(keep).sort((a, b) => worth(b) - worth(a));
  switch (by) {
    case "winners": return of((h) => inkWon(h) > 0, (h) => h.total!);
    case "losers": return of((h) => inkWon(h) < 0, (h) => -h.total!);
    case "newest": return of((h) => inkHas(h) && !!h.book?.buys, (h) => h.book!.first);
    case "longest": return of((h) => inkHas(h) && !!h.book?.since, (h) => -h.book!.since);
    case "left": return of(inkLeft, (h) => h.book!.last);
    default: return list.filter(inkHas);
  }
}

/** "3d 4h", "2h 5m", "7m", "<1m". */
export function inkFor(seconds: number | null): string {
  if (seconds === null || !(seconds >= 0)) return "-";
  const m = Math.floor(seconds / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d ? `${d}d${h % 24 && d < 10 ? ` ${h % 24}h` : ""}` : h ? `${h}h${m % 60 ? ` ${m % 60}m` : ""}` : m ? `${m}m` : "<1m";
}

/** The whole list as a table for a spreadsheet. An unknown figure stays empty. */
export function inkHoldersCsv(list: readonly InkHolder[], coin: string, names: (address: string) => string): string {
  const n = (v: number | null | undefined, digits: number) => (v === null || v === undefined ? "" : v.toFixed(digits).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")), at = (t?: number) => (t ? new Date(t * 1000).toISOString() : "");
  const c = coin.toLowerCase();
  return [`address,name,tokens,percent_of_supply,buys,sells,bought_${c},sold_${c},gained_by_sales_${c},gained_on_holdings_${c},total_${c},total_percent,first_trade,last_trade`,
    ...list.map((h) => [h.address, names(h.address), n(h.held, 6), n(h.held === null ? null : (h.held / INK_SUPPLY) * 100, 6), h.book?.buys ?? 0, h.book?.sells ?? 0, n(h.book?.paid ?? 0, 9), n(h.book?.got ?? 0, 9), n(h.total === null ? null : h.book!.made, 9), n(h.total === null ? null : h.open, 9), n(h.total, 9), n(h.pct, 2), at(h.book?.first), at(h.book?.last)].join(","))].join("\n");
}
