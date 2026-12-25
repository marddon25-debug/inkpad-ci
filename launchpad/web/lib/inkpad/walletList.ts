// Wallets by the hundred: what was pasted, or what a file says, as the lines "0xwallet amount" that a list is sent by (./airdrop.ts).
//
// Only what is plain is put right by itself: a heading, a number in front, a token's name behind, signs nobody sees, a private key
// beside its wallet, and commas and points that can be read in one way only, by themselves or by the other numbers that came with
// them. What could be read in two ways stays as it was written; the list then says which line it is, and one press puts all lines
// of that kind right (inkListCures). Nothing is added up before every number on the list is plain. Pure: tested in
// scripts/inkpad-wallet-list.test.mjs.
import { formatUnits } from "viem";
import { INK_POINT, inkAddressTypo, inkAirdropAmount } from "./airdrop";
import { inkHasKey, inkWithoutKeys } from "./secrets";

/** Signs nobody sees and a copied text can carry. */
const UNSEEN = /[\u00ad\u200b-\u200f\u2060\ufeff]/g;
/** Thousands set apart by a hard space or an apostrophe: 1 000 000, 1'000'000. */
const APART = /(^|[^0-9A-Za-z.,])(\d{1,3}(?:[\u00a0\u2007\u202f'\u2019]\d{3})+)(?![0-9A-Za-z])/g;
const ADDR = /^0x[0-9a-fA-F]{40}$/, ZERO = /^0x0{40}$/;

const PLAIN = /^\d+(?:\.\d+)?$/;
/** Commas that can only stand between thousands: two or more of them, or one with a point behind it (1,00,000 is a lakh). */
const COMMAS = /^[1-9]\d{0,2}(?:(?:,\d{3}){2,}(?:\.\d+)?|,\d{3}\.\d+)$|^[1-9]\d?(?:,\d{2})+,\d{3}(?:\.\d+)?$/;
/** The same with points, as half of the world writes it: 1.000.000, 1.000,50. */
const POINTS = /^[1-9]\d{0,2}(?:(?:\.\d{3}){2,}(?:,\d+)?|\.\d{3},\d+)$/;
/** One comma and three figures: a thousand to some, one and a bit to others. (INK_POINT is the same with a point.) */
const COMMA = /^[1-9]\d{0,2},\d{3}$/;
/** A comma where others write a point. */
const DECIMAL = /^\d+,\d+$/;
const isNumber = (n: string) => PLAIN.test(n) || COMMAS.test(n) || POINTS.test(n) || DECIMAL.test(n);

/** The sign that stands in front of the decimals. "": the numbers do not show it, or do not agree. */
type Sign = "." | "," | "";
function signOf(all: readonly string[]): Sign {
  const point = all.some((n) => COMMAS.test(n) || (n.includes(".") && PLAIN.test(n) && !INK_POINT.test(n))), comma = all.some((n) => POINTS.test(n) || (DECIMAL.test(n) && !COMMA.test(n)));
  return point === comma ? "" : point ? "." : ",";
}
/** A number in plain form. null: it can be read in two ways, and `sign` does not say which. */
function plainOf(n: string, sign: Sign = ""): string | null {
  if (COMMA.test(n)) return sign ? n.replace(",", sign === "." ? "" : ".") : null;
  if (INK_POINT.test(n)) return sign ? (sign === "." ? n : n.replace(".", "")) : null;
  return PLAIN.test(n) ? n : COMMAS.test(n) ? n.replace(/,/g, "") : n.replace(/\./g, "").replace(",", ".");
}
/** A line as it goes onto the list. A number that is still open keeps its comma, or has a semicolon in front of it where it has a point:
 *  the list asks about both (./airdrop.ts). */
function lineOf(wallet: string, n: string, sign: Sign = ""): string {
  if (!n) return wallet;
  const plain = plainOf(n, sign);
  return plain !== null ? `${wallet} ${plain}` : `${wallet}${INK_POINT.test(n) ? ";" : " "}${n}`;
}

/** Words behind a number that make another number of it, by the noughts they stand for. */
const NOUGHTS: ReadonlyMap<string, number> = new Map(([[3, "k tsd tausend thousand thousands"], [5, "lakh lakhs"], [6, "m mm mio mln mill million millions millionen millones"], [7, "crore crores"], [9, "b bn mrd mld mlrd billion billions milliard milliards milliarde milliarden"]] as const).flatMap(([n, words]) => words.split(" ").map((w) => [w, n] as const)));
/** Words that stand for more than one number, or say that it counts something else than the token. */
const OTHER = /^(?:mil|mille|tys|kk|cr|t|tn|trn|trillions?|bio|hundred|dozen|percent|pct|w?eth(?:er|ereum)?\d*|g?wei|k?btc|wbtc|bitcoins?|sats?|usd\w*|dai|dollars?|eur\w*|sol|bnb|%|\$|€|£)$/i;
const word = (w: string) => w.replace(/^\$/, "").replace(/\.$/, "").toLowerCase();
const counts = (w: string) => NOUGHTS.has(word(w)) || OTHER.test(word(w));
/** A token's name: $ink, INK, tokens. (Anything else is asked about.) */
const isName = (w: string) => !counts(w) && (/^\$[A-Za-z][A-Za-z0-9.]*$/.test(w) || /^[A-Z][A-Z0-9]+$/.test(w) || /^tokens?$/i.test(w));
/** A share, or a value in money: beside a number of its own it is not the amount. */
const ASIDE = /^(?:[\d.,]+\s?[%$€£]|[$€£]\s?[\d.,]+)$/;

/** As Ink's own tools write it: no 0X, and capitals only where they are a spell check. */
const wallet = (w: string) => { const a = `0x${w.slice(2)}`; return /[a-f]/.test(a.slice(2)) ? a : a.toLowerCase(); };

/** The cells of a line that has some, and what stands between them on the list: a comma of a plain csv may as well be one of a number, and
 *  stays; all others are borders for sure. null: plain text. */
function cellsOf(line: string): { cells: string[]; by: string } | null {
  // (a number in brackets is an accountant's minus, and stays one)
  const tidy = (c: string) => c.replace(/^\W*\([\s$€£]*\d[\d.,]*\s*\)\W*$/.test(c) ? /["[\]{}]/g : /["[\](){}]/g, "").trim().replace(/^[A-Za-z_ ]+:\s*/, "");
  if (line.includes("\t")) return { cells: line.split("\t").map(tidy), by: "; " };
  if (line.includes('"')) {
    const cells: string[] = [];
    let cell = "", inside = false;
    for (const c of line) {
      if (c === '"') inside = !inside;
      if (!inside && (c === "," || c === ";")) { cells.push(cell); cell = ""; } else cell += c;
    }
    return { cells: [...cells, cell].map(tidy), by: "; " };
  }
  if (line.includes(";")) return { cells: line.split(";").map(tidy), by: "; " };
  // (right behind a wallet a comma is the border of a cell; with a space behind it, it is one of a sentence)
  return /0x[0-9a-f]{40},\S/i.test(line) ? { cells: line.split(",").map(tidy), by: "," } : null;
}

interface Piece {
  wallet: string;
  /** the one number that belongs to it, as it is written. "": none. null: there are more of them, or it is something else */ n: string | null;
  /** the numbers in front: which line it is, or the amount */ front: string[] | null;
  /** how it stands on the list while that is open: from the wallet on, and all of it */ tail: string; line: string;
}
/** What a cell, or the text behind a wallet, says as a number. */
function numberIn(text: string): string | null {
  const [n = "", ...unit] = text.trim().split(/[,;]?\s+/);
  if (!/\d/.test(text)) return counts(text.trim()) ? null : ""; // (a name, or a yes and a no)
  return isNumber(n) && (!unit.length || (unit.length === 1 && isName(unit[0]))) ? n : null;
}
const WHEN = /^\d{1,4}([-/.])\d{1,2}\1\d{1,4}(?:T.*)?$|^\d{1,2}:\d{2}/;
/** The numbers in front of a wallet. A name is none, nor is a day or a time. null: something that may be the amount, and is no number. */
function frontOf(text: string): string[] | null {
  const words = text.replace(/["[\](){}]/g, " ").trim().split(/,\s*$/.test(text) ? /[\s,;|]+/ : /[,;|]?\s+|[;|]/).map((w) => w.replace(/^#|[.,:]$/g, "")).filter(Boolean);
  const all = words.filter((w) => /^[$€£+-]?\d/.test(w) && !WHEN.test(w));
  return all.every(isNumber) && !(all.length && words.some(counts)) ? all : null;
}

/** The wallets of one line with what belongs to each. []: no wallet in it. */
function piecesOf(line: string): Piece[] {
  const at = [...line.matchAll(/(^|[^0-9a-zA-Z])(0x[0-9a-f]{40})(?![0-9a-zA-Z])/gi)].map((m) => (m.index ?? 0) + m[1].length), whole = line.replace(/"/g, "");
  if (!at.length) return [];
  const read = (from: number, to: number, before: string): Piece => {
    const w = wallet(line.slice(from, from + 42)), after = line.slice(from + 42, to).replace(/["[\](){}]/g, "").replace(/[\s,;]+$/, ""), front = frontOf(before);
    return { wallet: w, n: numberIn(after.replace(/^[\s,;:|]*/, "")), front, tail: w + after, line: front ? [...front, w + after].join(" ") : whole };
  };
  if (at.length > 1) {
    // (a row of wallets in one line, each alone or each with its amount; anything else says who paid whom, or worse)
    const all = at.map((from, i) => read(from, at[i + 1] ?? line.length, i ? "" : line.slice(0, from)));
    return !all[0].front?.length && all.every((p) => p.n !== null && !!p.n === !!all[0].n) ? all : [{ ...all[0], front: [], n: null, tail: whole }];
  }
  const rows = cellsOf(line);
  if (!rows) return [read(at[0], line.length, line.slice(0, at[0]))];
  const { cells, by } = rows, mine = line.slice(at[0], at[0] + 42), w = wallet(mine), i = cells.findIndex((c) => c.includes(mine));
  const behind = [cells[i].slice(cells[i].indexOf(mine) + 42), ...cells.slice(i + 1)].map((c) => c.replace(/^[\s,;:|]+|[\s,;]+$/g, "")).filter((c) => /\d/.test(c) || counts(c));
  const own = behind.filter((c) => !ASIDE.test(c)), of = own.length ? own : behind, front = frontOf(`${cells.slice(0, i).join(" ")} `), tail = of.length ? `${w}${by === "," ? by : " "}${of.join(by)}` : w;
  return [{ wallet: w, n: of.length > 1 ? null : numberIn(of[0] ?? ""), front, tail, line: front ? [...front, tail].join(by) : whole }];
}

export interface InkListRead { text: string; /** what of it was left out, in words */ said: string }
/** A pasted text or a file as a list. `stood`: the list as it was before that came to it: its lines stay as they are, and say nothing
 *  about how the new ones are to be read. */
export function inkListRead(text: string, stood = ""): InkListRead {
  let keys = 0, other = 0, twice = 0;
  const old = new Set(stood.split(/\r?\n/).map((l) => l.trim())), all: { raw: string; pieces: Piece[]; old?: true }[] = [];
  const clean = text.replace(UNSEEN, "").replace(APART, (_, a: string, n: string) => a + n.replace(/\D/g, "")).replace(/[\u00a0\u2007\u202f]/g, " ");
  // (a program may write all of its rows into one line)
  for (const row of clean.replace(/([}\]])\s*,\s*(?=[{[])/g, "$1\n").split(/\r\n|\r|\n/)) {
    let raw = row.trim();
    if (!raw) continue;
    if (inkHasKey(raw)) { keys++; raw = inkWithoutKeys(raw).replace(/^[\s,;"]+$/, ""); if (!raw) continue; }
    if (old.has(raw)) { all.push({ raw, pieces: [], old: true }); continue; }
    const pieces = piecesOf(raw);
    // (without a figure it is a heading or a remark; "name.eth" is somebody, and is asked about)
    if (!pieces.length && !/\d/.test(raw) && !/[a-z0-9-]\.[a-z]/i.test(raw)) { other++; continue; }
    all.push({ raw, pieces });
  }
  const pieces = all.flatMap((l) => l.pieces), fronts = pieces.map((p) => (p.front?.length === 1 && /^\d+$/.test(p.front[0]) ? Number(p.front[0]) : NaN)), sign = signOf(pieces.flatMap((p) => p.n || []));
  const numbered = fronts.every((n, i) => (i ? n === fronts[i - 1] + 1 : n === 1 || (fronts.length > 1 && !Number.isNaN(n))));
  // (two in every line may be who got something and who sent it: all of them are on the list, and that is said)
  const wide = all.filter((l) => l.pieces.length > 1).length;
  const had = new Map<string, string>(), lines: string[] = [];
  for (const { raw, pieces, old } of all) {
    if (!pieces.length) {
      const [w = "", n = ""] = old ? raw.split(/[\s,;]+/) : [], k = w.toLowerCase();
      if (ADDR.test(w)) { if (had.get(k) === "" && !n) { twice++; continue; } if (!had.has(k)) had.set(k, n); }
      lines.push(raw); continue;
    }
    for (const p of pieces) {
      if (!numbered && (!p.front || p.front.length)) { lines.push(p.line); continue; }
      if (p.n === null) { lines.push(p.tail); continue; }
      const k = p.wallet.toLowerCase();
      if (had.get(k) === "" && !p.n) { twice++; continue; }
      if (!had.has(k)) had.set(k, p.n);
      lines.push(lineOf(p.wallet, p.n, sign));
    }
  }
  const some = (n: number, one: string, more: string) => (n ? [`${n.toLocaleString("en-US")} ${n === 1 ? one : more}`] : []);
  const out = [...some(keys, "private key", "private keys"), ...some(twice, "repeated wallet", "repeated wallets"), ...some(other, "line without a wallet", "lines without a wallet")];
  const said = [...(wide > 1 ? [`${wide.toLocaleString("en-US")} lines had more than one wallet: all of them are on the list.`] : []), ...(out.length ? [`Left out: ${out.join(", ").replace(/, ([^,]*)$/, " and $1")}.`] : [])];
  return { text: lines.join("\n"), said: said.join(" ") };
}

/** What a list that can be sent takes 1.000 for: typed by hand it is one, and nobody was asked. "": there is no such number on it. */
export function inkListPoint(text: string): string {
  for (const line of text.split("\n")) { const n = line.trim().split(/[\s,;]+/)[1] ?? ""; if (INK_POINT.test(n)) return `${n} is read as ${Number(n)}, not as ${n.replace(".", "")}.`; }
  return "";
}

/** 1.5 with six noughts, by its figures: nothing is rounded. */
function withNoughts(n: string, noughts: number): string {
  const [whole, part = ""] = n.split("."), all = whole + part.padEnd(noughts, "0"), at = whole.length + noughts, rest = all.slice(at).replace(/0+$/, "");
  return all.slice(0, at).replace(/^0+(?=\d)/, "") + (rest ? `.${rest}` : "");
}

/** What is wrong with a line. "bad": it cannot be read at all. "comma", "point": its number can be read in two ways, or is not plain. "cells":
 *  there is more than one number, or it stands in front. "noughts": 5M. "name": a word that may be the token's name. */
type Fault = "" | "bad" | "comma" | "point" | "cells" | "noughts" | "name" | "twice" | "own" | "no";
interface Row {
  line: string; w: string; k: string; fault: Fault;
  /** its numbers, those in front first, and how they are written: "" when some stand in front and some behind */ ns: string[]; rest: string;
  /** they are cells with commas between them */ commas: boolean; /** the word behind the number */ unit: string;
}
function rowOf(line: string): Row {
  const at = [...line.matchAll(/(?:^|[\s,;])(0x[0-9a-fA-F]{40})(?=$|[\s,;])/g)], w = at.length === 1 ? at[0][1] : line.split(/[\s,;]+/)[0], from = line.indexOf(w), tail = line.slice(from + w.length);
  const gap = /^[\s,;]*/.exec(tail)![0], rest = tail.slice(gap.length).replace(/[\s,;]+$/, ""), bare = gap === "," && !/[\s;]/.test(rest);
  const before = line.slice(0, from).replace(/[\s,;]+$/, ""), front = frontOf(line.slice(0, from)), cells = rest ? (bare ? rest.split(",") : rest.split(/[,;]?\s+|;/)) : [], ns = [...(front ?? []), ...cells];
  const row = (fault: Fault, more: Partial<Row> = {}): Row => ({ line, w, k: w.toLowerCase(), rest: before && rest ? "" : before || rest, ns, unit: "", commas: before ? !/[\s;]/.test(before) : bare, fault, ...more });
  if (at.length !== 1 || ZERO.test(w) || inkAddressTypo(w) || !front) return row("bad");
  if (!ns.length) return row(before ? "bad" : "");
  if (ns.every(isNumber)) {
    const [n] = ns;
    if (ns.length > 1 || before) return row("cells");
    return row(gap.includes(";") && INK_POINT.test(n) ? "point" : !PLAIN.test(n) ? "comma" : Number(n) > 0 ? "" : "bad");
  }
  const m = before ? null : /^(\d[\d.,]*)\s*(\$?[A-Za-z][A-Za-z0-9.]*)$/.exec(rest);
  if (!m || !isNumber(m[1]) || OTHER.test(word(m[2]))) return row("bad");
  const noughts = NOUGHTS.has(word(m[2]));
  return noughts && plainOf(m[1]) === null ? row("bad") : row(noughts ? "noughts" : "name", { ns: [m[1]], unit: m[2] });
}

export interface InkCure { label: string; text: string }
const PLACE = ["first", "second", "third", "fourth", "fifth"];
/** One press each for what is wrong with a list, by its first line that is: for all lines with the same fault. Lines that cannot be read
 *  come before wallets that repeat, as on the list itself. `own`: a wallet that is not to be on it. `no`: wallets that cannot be paid
 *  (lower case). `most`: so many can be on it. */
export function inkListCures(text: string, { own = "", no, most = Infinity }: { own?: string; no?: ReadonlySet<string>; most?: number } = {}): InkCure[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), seen = new Set<string>(), rows = lines.map(rowOf);
  for (const r of rows) {
    const again = seen.has(r.k);
    if (r.fault !== "bad") seen.add(r.k);
    if (!r.fault) r.fault = again ? "twice" : own && r.k === own.toLowerCase() ? "own" : no?.has(r.k) ? "no" : "";
  }
  const first = rows.find((r) => r.fault && !["twice", "own", "no"].includes(r.fault))?.fault ?? (["twice", "own", "no"] as const).find((f) => rows.some((r) => r.fault === f));
  if (!first) return rows.length > most ? [{ label: `Keep the first ${most}`, text: lines.slice(0, most).join("\n") }] : [];
  let hit = rows.filter((r) => r.fault === first);
  const [one] = hit;
  if (first === "name") hit = hit.filter((r) => word(r.unit) === word(one.unit));
  const without = (label: string): InkCure => ({ label, text: rows.filter((r) => !hit.includes(r)).map((r) => r.line).join("\n") });
  // (when that is every line there is, nothing of the list would be left)
  const out = hit.length < rows.length ? [without(`Take out ${hit.length === 1 ? "this line" : `these ${hit.length.toLocaleString("en-US")} lines`}`)] : [];
  const put = (label: string, as: (r: Row) => string): InkCure => ({ label, text: rows.map((r) => (hit.includes(r) ? as(r) : r.line)).join("\n") });
  if (first === "own") return [without("Take your own wallet out")];
  if (first === "no") return [without(`Take out ${hit.length === 1 ? "this wallet" : `these ${hit.length} wallets`}`)];
  if (first === "bad") return out;
  if (first === "twice") {
    const sums = new Map<string, bigint | null>();
    for (const r of rows) { const n = r.ns.length ? inkAirdropAmount(r.ns[0], 36) : null, was = sums.get(r.k); sums.set(r.k, was === undefined ? n : was === null || n === null ? null : was + n); }
    const firsts = rows.filter((r) => r.fault !== "twice"), sure = hit.every((r) => sums.get(r.k));
    return [
      ...(sure ? [{ label: "Add them up", text: firsts.map((r) => (hit.some((h) => h.k === r.k) ? `${r.w} ${formatUnits(sums.get(r.k)!, 36)}` : r.line)).join("\n") }] : []),
      { label: "Keep the first of each", text: firsts.map((r) => r.line).join("\n") },
    ];
  }
  if (first === "noughts") { const as = (r: Row) => withNoughts(plainOf(r.ns[0])!, NOUGHTS.get(word(r.unit))!); return [put(`Read ${one.rest} as ${as(one)}`, (r) => `${r.w} ${as(r)}`), ...out]; }
  if (first === "name") return [put(`Read ${one.rest} as ${plainOf(one.ns[0]) ?? one.ns[0]}`, (r) => lineOf(r.w, r.ns[0])), ...out];
  if (first === "cells") {
    // Which of them is it? A row that counts one, two, three is not. Three figures behind each border: it can be one number as well
    const of = Math.min(...hit.map((r) => r.ns.length)), column = (i: number) => hit.map((r) => r.ns[i]), rank = (i: number) => hit.length > 1 && column(i).every((n, j, all) => /^\d+$/.test(n) && (!j || Number(n) === Number(all[j - 1]) + 1));
    if (of === 1) return [put(hit.every((r) => r.ns.length === 1) ? `Read ${one.ns[0]} as the amount` : `Take the first number (${one.ns[0]})`, (r) => lineOf(r.w, r.ns[0])), ...out];
    const near = hit.every((r) => r.rest && !r.rest.includes(";")), whole = near && hit.every((r) => /^[1-9]\d{0,2}$/.test(r.ns[0]) && r.ns.slice(1).every((n) => /^\d{3}$/.test(n))), torn = hit.some((r) => r.ns.slice(1).some((n) => /^0\d/.test(n)));
    const joined = whole ? [put(`Read ${one.rest} as ${one.ns.join("")}`, (r) => `${r.w} ${r.ns.join("")}`)] : near && hit.every((r) => r.commas && r.ns.length === 2 && r.ns.every((n) => /^\d+$/.test(n))) ? [put(`Read ${one.rest} as ${one.ns.join(".")}`, (r) => `${r.w} ${r.ns.join(".")}`)] : [];
    const picks = torn ? [] : Array.from({ length: Math.min(of, PLACE.length) }, (_, i) => i).filter((i) => !rank(i)), ranked = !torn && picks.length < of;
    const take = picks.map((i) => put(`Take the ${PLACE[i]} number (${one.ns[i]})`, (r) => lineOf(r.w, r.ns[i])));
    return [...(ranked ? [...take, ...joined] : [...joined, ...take]), ...out];
  }
  // a comma or a point: for thousands, or in front of the decimals. The other numbers of that kind tell which; where they do not, the person does
  const sign = signOf(rows.flatMap((r) => (r.fault === "comma" || r.fault === "point" ? r.ns : []))), open = hit.find((r) => plainOf(r.ns[0], sign) === null), it = (open ?? one).ns[0];
  const read = (s: Sign): InkCure => { const as = (n: string) => plainOf(n, s)!, to = first === "point" ? as(it).replace(/\.0+$/, "") : as(it); return put(to === it ? `Keep ${it}` : `Read ${it} as ${to}`, (r) => `${r.w} ${as(r.ns[0])}`); };
  return !open ? [read(sign)] : [read(first === "point" ? "," : "."), read(first === "point" ? "." : ",")];
}
