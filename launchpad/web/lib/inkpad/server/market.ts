import "server-only";
// The market of all of Ink as the terminal shows it. Prices, the day's change, market caps and the little price lines are the
// chain's own, read out of the pools; the day's volume (which would take every trade of the day) and the pictures come from
// DexScreener. A figure that did not read is null and the page shows "-".
//
// Three speeds, so that a visitor never waits for the slow part: which tokens belong in the list and what they did a day ago
// (every ten minutes), what they cost now (every half minute: one small question), everything else on demand. What DexScreener
// says comes in behind all of them: without it the list is as long and has its prices, only its volumes are "-".
// What all pools hold and what they cost a day ago takes longest to read, so servers share that (readingSince). What they cost now, and
// all there is to know of those that are less than a day old, each of them reads itself.
import { createHash } from "node:crypto";
import { getAddress, parseAbi } from "viem";
import { CRUMBS, greedy, pictureOf, deepOf, firstPrice, idOf, inHub, isEth, lineOf, otherOf, plainName, leftOut, priceBy, rateOf, searchTokens, slightOnes, sortMarket, THIN, timeOfBlock, twinOf, usable, V3_FACTORY, waysTo, worthOf, type MarketRow, type PoolRow, type State, type TokenMarket, type TokenRow, type Worth } from "../market";
import { ETH, WETH } from "../swap/route";
import { POOL_MANAGER } from "../swap/sim";
import type { Market } from "../swap/rows";
import { V2_ROUTERS } from "../swap/ways";
import { within } from "../../within";
import { behind } from "../../server/behind";
import { mapLimited } from "../../server/cache";
import { rateLimit } from "../../server/comments";
import { catalogue, knowsMore, lookedAt, withOlder, withSleepers, namesOf, poolName, type Catalogue } from "./catalogue";
import { keepFor } from "./keep";
import { headNow, manyAt, olderAt, rootsAt, standAt } from "./poolState";
import { canBeReplaced } from "./program";
import { lostIn, prove, PROVE_FIRST, recallProofs, type ToProve } from "./proof";

const DAY = 86_400, HALF_HOUR = 1_800_000;
const onManager = (p: PoolRow) => p.kind === "v4";
/** A pair for two coins of about the same worth: its price is not what stands on one side for what stands on the other. */
const isEven = (p: PoolRow) => p.kind === "solid" && p.fee === 1;
const plain = (t: TokenRow) => ({ symbol: plainName(t.symbol, 16) || "?", name: plainName(t.name, 32) });
/** One at a time: who asks meanwhile gets the same. One that does not end (lib/within.ts) is given up after `ms`: else every later
 *  look would wait with it. */
const oneOf = <T>(ms: number, work: () => Promise<T>) => { let now: Promise<T> | null = null; return () => (now ??= within(work(), ms).finally(() => { now = null; })); };
const pause = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms));

/** What stands in these pools now. `price`: only where they stand, and not how deep (half the question). */
async function statesOf(pools: readonly PoolRow[], price = false): Promise<Map<PoolRow, State>> {
  const v4 = pools.filter(onManager), old = pools.filter((p) => !onManager(p) && !isEven(p)), out = new Map<PoolRow, State>();
  const [now, rest] = await Promise.all([price ? rootsAt(v4).then((l) => l.map((root) => ({ root, liquidity: 0 }))) : standAt(v4), olderAt(old, undefined, price)]);
  v4.forEach((p, i) => { if (now[i].root > 0) out.set(p, now[i]); });
  old.forEach((p, i) => { const s = rest[i]; if (s) out.set(p, s); });
  return out;
}

const SUPPLY = parseAbi(["function totalSupply() view returns (uint256)"]), supplies = new Map<string, { at: number; n: number }>();
/** How many of these tokens there are now: many burn some with every trade, and some can be made more of. */
async function readSupplies(tokens: readonly TokenRow[], maxAgeMs: number): Promise<void> {
  const old = tokens.filter((t) => Date.now() - (supplies.get(t.address)?.at ?? 0) > maxAgeMs);
  if (!old.length) return;
  const said = await manyAt(old.map((t) => ({ address: t.address, abi: SUPPLY, functionName: "totalSupply" })));
  if (supplies.size > 6_000) supplies.clear();
  said.forEach((r, i) => { if (r.status === "success") supplies.set(old[i].address, { at: Date.now(), n: Number(r.result as bigint) / 10 ** old[i].decimals }); });
}
const supplyOf = (t: TokenRow): number | null => supplies.get(t.address)?.n ?? t.supply;

// ------------------------------------------------------------------------------------------------- volumes and pictures

interface Dex { /** the pool it takes for the token's own */ pool: string; price: number | null; /** what was traded there today */ volume: number | null; /** and in all its pools, where that was asked */ all?: number; /** when it was */ whole?: number; liquidity: number | null; /** of the fullest of all its pools */ most?: number; change: number | null; image: string | null }
interface DexPair { pairAddress?: string; priceUsd?: string; baseToken?: { address?: string }; volume?: { h24?: number }; liquidity?: { usd?: number }; priceChange?: { h24?: number }; info?: { imageUrl?: string } }
const DEX_MS = 600_000, dexKept = keepFor("volumes"), num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** What it said of each token, and when. null = it knows none of that address. */
const heard = new Map<string, { at: number; d: Dex | null }>();
/** Until then it is left alone: it has just not answered. */
let deaf = 0;
/** How long it is told. */
const TOLD_MS = 5_400_000 + DEX_MS;
const dexOf = (t: string): Dex | null => { const h = heard.get(t); return h?.d && Date.now() - h.at < TOLD_MS ? h.d : null; };
/** A coin that others are traded against (a dollar, bitcoin) is named with a small pool on the side: until all its pools were heard
 *  of, nothing is known of what is traded in it and stands in it. */
const aside = (t: string, d: Dex, of = board?.of): boolean => d.all === undefined && !!of?.hub.has(t);
const volumeOf = (t: string): number | null => { const d = dexOf(t); return d && !aside(t, d) ? Math.max(d.all ?? 0, d.volume ?? 0) : null; };
/** What it says stands in the pools of a token with this price. Not where next to nothing can be got out of the pool it means
 *  and the price comes from another one, or it names what millions of a worthless token in there would be worth. (`here`: what
 *  can be got out of pools that were read just now, by their number: the lists know nothing of one that sleeps.) */
const liquidityOf = (t: string, w: Worth | undefined, here?: ReadonlyMap<string, number>): number | null => {
  const d = dexOf(t), said = d?.liquidity ?? 0, read = d ? here?.get(d.pool) : undefined, left = read === undefined ? (d ? board?.thin.get(d.pool) : undefined) : read < THIN ? read : undefined;
  if (d && aside(t, d)) return null;
  return Math.max(d?.most ?? 0, left === undefined || (w?.pool && idOf(w.pool) === d?.pool && said <= 10_000 * left) ? said : 0) || null;
};
const isDue = (t: string): boolean => { const h = heard.get(t); return !h || Date.now() - h.at > (!h.d ? 120_000 : aside(t, h.d) ? 60_000 : DEX_MS); };
const askedOf = async (path: string): Promise<DexPair[] | null> => {
  const ask = async (): Promise<unknown> => { const r = await fetch(`https://api.dexscreener.com/${path}`, { cache: "no-store", signal: AbortSignal.timeout(5_000) }); return r.ok ? r.json() : null; };
  try { const said = await within(ask(), 6_000); return Array.isArray(said) ? (said as DexPair[]) : null; } catch { return null; }
};
/** Of each token among these the pool that the most was traded in today. */
function busiest(said: readonly DexPair[]): Map<string, Dex> {
  const of = new Map<string, Dex>();
  for (const p of said) {
    const t = p.baseToken?.address?.toLowerCase(), volume = num(p.volume?.h24) ?? 0;
    if (t && p.pairAddress && !((of.get(t)?.volume ?? -1) >= volume)) of.set(t, { pool: p.pairAddress.toLowerCase(), price: num(Number(p.priceUsd || NaN)), volume, liquidity: num(p.liquidity?.usd), change: num(p.priceChange?.h24), image: pictureOf(p.info?.imageUrl) });
  }
  return of;
}
function hear(tokens: readonly string[], said: readonly DexPair[]): void {
  const at = Date.now(), of = busiest(said);
  if (heard.size > 6_000) for (const [t, h] of heard) if (at - h.at > 3_600_000) heard.delete(t);
  for (const t of tokens) {
    const d = of.get(t) ?? null, h = heard.get(t), was = h?.d, whole = was?.all === undefined ? 0 : was.whole ?? h!.at, full = was && at - whole < TOLD_MS ? was : null;
    // (What all its pools came to is told as long as anything else, and then no more: a token with one pool left is not asked about that way again, and
    // would show the trades of its best day for ever. Until then it also keeps the pool that the most is traded in: this answer names one of them, and
    // now and then a stranger's on the side)
    heard.set(t, { at, d: d && full ? { ...(d.pool !== full.pool && (d.volume ?? 0) < (full.volume ?? 0) ? full : d), all: full.all, most: full.most, whole } : d });
  }
}
/** Asks about these tokens, thirty at a time, the first ones first. What is refused (it is over its limit for a moment) is
 *  asked once more, and when four in a row get no answer nobody else is asked. False = something stayed unheard. */
async function askDex(tokens: readonly string[]): Promise<boolean> {
  let parts: string[][] = [];
  for (let i = 0; i < tokens.length; i += 30) parts.push(tokens.slice(i, i + 30));
  for (let round = 0, no = 0; parts.length && round < 2 && no < 4; round++) {
    const left: string[][] = [];
    if (round) await pause(1_500);
    await mapLimited(parts, 4, async (part) => {
      const said = no < 4 ? await askedOf(`tokens/v1/ink/${part.join(",")}`) : null;
      if (said) { no = 0; hear(part, said); } else { no++; left.push(part); }
    });
    parts = left;
  }
  return !parts.length;
}
/** What was traded today in all pools of a token, and how much its deepest one holds: asked for those that have several, since
 *  the answer above is about one, and for a coin that others are traded against about a small one. */
async function askAll(tokens: readonly string[]): Promise<void> {
  let no = 0;
  await mapLimited([...tokens], 4, async (t) => {
    const said = no < 4 ? await askedOf(`token-pairs/v1/ink/${t}`) : null, h = heard.get(t);
    if (!said) no++;
    else if (h?.d) { const top = busiest(said).get(t); h.d = { ...h.d, ...(top && { ...top, image: top.image ?? h.d.image }), whole: Date.now(), all: said.reduce((sum, p) => sum + (num(p.volume?.h24) ?? 0), 0), most: said.reduce((most, p) => (board?.thin.has(p.pairAddress?.toLowerCase() ?? "") ? most : Math.max(most, num(p.liquidity?.usd) ?? 0)), 0) }; }
  });
}

/** Volumes and price lines as another server had them within the last hour and a half: a new one begins with those. */
const linesKept = keepFor("lines"), slotNow = () => Math.floor(Date.now() / HALF_HOUR);
let recalled: Promise<void> | null = null, keptIn = { dex: 0, lines: 0 };
const recall = () => (recalled ??= within((async () => {
  const now = slotNow(), last = async (from: ReturnType<typeof keepFor>) => { const texts = await Promise.all([now, now - 1, now - 2].map((s) => from.get(`${s}`))), i = texts.findIndex((x) => !!x); return i < 0 ? null : { text: texts[i]!, fresh: i === 0 }; };
  const [d, l] = await Promise.all([last(dexKept), last(linesKept)]);
  if (d) {
    const { at, of } = JSON.parse(d.text) as { at: number; of: [string, Dex][] };
    // (from this half hour: good until the next round, and nothing has to be asked before the list is there)
    for (const [t, x] of of) if (!heard.has(t)) heard.set(t, { at: d.fresh ? Math.max(at, Date.now() - DEX_MS / 2) : at, d: x });
    if (d.fresh) keptIn.dex = now;
  }
  if (l && !line.of.size) { const { at, of } = JSON.parse(l.text) as { at: number; of: [string, string][] }; line = { at, of: new Map(of) }; if (l.fresh) keptIn.lines = now; }
})(), 5_000).catch((e) => console.warn("[ink] kept figures unread:", (e as Error)?.message)));

/** The same for a few tokens somebody looks up. Nobody waits long for it, and not at all when something is known already. */
async function figuresOf(tokens: readonly string[]): Promise<void> {
  const ask = tokens.filter(isDue).slice(0, 30);
  if (!ask.length || Date.now() < deaf || !rateLimit("ink-dex", 60, 60_000)) return;
  const asking = askDex(ask).then((all) => { if (!all) deaf = Date.now() + 30_000; });
  behind(asking);
  if (ask.some((t) => !dexOf(t))) await Promise.race([asking, pause(1_200)]);
}

// ------------------------------------------------------------------------------------------------------------- the list

const LIST = 900, NEW = 200, /** launches since the board, and shortly before it: 250 pools an hour on 2026-12-24 */ YOUNG = 600, BOARD_MS = 600_000, PRICE_MS = 25_000, A_DAY = DAY * 1_000;
/** What the chain alone says of every pool that holds something, now and a day ago. */
interface Stand { /** when it was read */ at: number; /** when it was read what the older pools hold, and what they cost a day before that */ read: number; /** as somebody left it, with nothing newer: only for a token's page */ quick: boolean; cat: Catalogue; now: Map<PoolRow, State>; was: Map<PoolRow, State>; /** within the day: its first price stands for yesterday's */ opened: Set<PoolRow>; traded: Set<PoolRow>; /** every token traded or launched today, the deepest first */ moved: string[]; /** the coins of the hub's own pools */ hub: ReadonlySet<string>; leads: (coin: string, w: Worth) => boolean }
interface Line { token: TokenRow; before: number | null }
interface Board { at: number; of: Stand; worth: Map<string, Worth>; lines: Line[]; /** the pools their prices hang on */ hot: PoolRow[]; /** the money in every living pool, in dollars */ deep: Map<PoolRow, number>; /** those with next to none, by their number */ thin: Map<string, number>; /** those that are asked about in all their pools */ several: string[]; /** how many DexScreener has not been heard about */ unheard: number }
let board: Board | null = null;
const decimalsBy = (cat: Catalogue) => (c: string): number => (c === ETH ? 18 : cat.token(c)?.decimals ?? 18);

/** What one server has read of all pools: what each of them held, and what it cost a day before. That takes four or five seconds, and more of a
 *  server's own time than all the rest, so the first one that does it in a half hour keeps it for all others. Nothing else is taken from there
 *  (standOf): no token may be missing, or be told at an old price, because somebody else did not know better. */
interface Reading { at: number; rows: Buffer; /** where each pool stands in them */ place: ReadonlyMap<string, number> }
/** (The number is that of this form: one that is written otherwise needs another.) */
const readingsKept = keepFor("stand1"), ROW = 25, SIX_HOURS = 12, shorts = new WeakMap<PoolRow, string>();
let reading: Reading | null = null;
/** A pool in eight bytes: by what it is, not by its place in a list (that changes), nor by its number (a slow hash for each of 9,000). */
const shortOf = (p: PoolRow): string => { let s = shorts.get(p); if (!s) shorts.set(p, (s = createHash("sha1").update(poolName(p)).digest("binary").slice(0, 8))); return s; };
const openReading = (at: number, rows: Buffer): Reading => { const place = new Map<string, number>(); for (let i = 0; i + ROW <= rows.length; i += ROW) place.set(rows.toString("latin1", i, i + 8), i); return { at, rows, place }; };
function toReading({ at, now, was, opened, traded }: Stand): Reading {
  const rows = Buffer.alloc(ROW * now.size), two = (s: State | undefined): number[] => (!s ? [0, 0] : "root" in s ? [s.root, s.liquidity] : [s.a, s.b]);
  [...now].forEach(([p, s], i) => {
    const w = was.get(p), to = ROW * i;
    rows.write(shortOf(p), to, "latin1");
    rows[to + 8] = ("root" in s ? 0 : 1) | (opened.has(p) ? 2 : 0) | (traded.has(p) ? 4 : 0) | (w ? 8 : 0);
    [...two(s), ...two(w)].forEach((n, k) => rows.writeFloatLE(n, to + 9 + 4 * k));
  });
  return openReading(at, rows);
}
function rowAt(rows: Buffer, i: number): { then: State; was: State | null; opened: boolean; traded: boolean } {
  const is = rows[i + 8], n = (k: number) => rows.readFloatLE(i + 9 + 4 * k), state = (k: number): State => (is & 1 ? { a: n(k), b: n(k + 1) } : { root: n(k), liquidity: n(k + 1) });
  return { then: state(0), was: is & 8 ? state(2) : null, opened: !!(is & 2), traded: !!(is & 4) };
}
/** (As exact as a reading has it.) */
const rounded = (s: State): State => ("root" in s ? { root: Math.fround(s.root), liquidity: s.liquidity } : { a: Math.fround(s.a), b: Math.fround(s.b) });
/** Kept for this half hour, and for these six hours: for whoever comes after a quiet night. (What is there already stays.) */
async function keepReading({ at, rows }: Reading): Promise<void> {
  const slot = Math.floor(at / HALF_HOUR), text = JSON.stringify({ at, pools: rows.toString("base64") });
  await Promise.all([`${slot}`, `long:${Math.floor(slot / SIX_HOURS)}`].map((key) => readingsKept.put(key, text)));
}
const unread = (e: unknown): null => { console.warn("[ink] kept pools unread:", (e as Error)?.message); return null; };
/** The newest reading there is, this server's own or another's, when it is at most so old. null: there is none, or it does not come in time. */
async function readingSince(most: number): Promise<Reading | null> {
  if (!most) return null;
  if (!reading || Date.now() - reading.at > HALF_HOUR) {
    const slot = slotNow(), long = Math.floor(slot / SIX_HOURS), keys = [`${slot}`, `${slot - 1}`, ...(most > HALF_HOUR ? [`${slot - 2}`, ...[0, 1, 2, 3, 4].map((n) => `long:${long - n}`)] : [])];
    const find = async () => { for (const key of keys) { const text = await readingsKept.get(key); if (text) { const { at, pools } = JSON.parse(text) as { at: number; pools: string }; return openReading(at, Buffer.from(pools, "base64")); } } return null; };
    const found = await Promise.race([find().catch(unread), pause(1_500)]);
    if (found && found.at > (reading?.at ?? 0)) reading = found;
  }
  return reading && Date.now() - reading.at <= most ? reading : null;
}

/** The first block that a pool can have been opened in. (Those that came with the site do not say it: not before its tokens were there.) */
const bornBy = (p: PoolRow, cat: Catalogue): number => p.born ?? Math.max(cat.token(p.a)?.born ?? 0, cat.token(p.b)?.born ?? 0);
const movedSince = (then: State, now: State): boolean => ("root" in now ? "root" in then && now.root !== then.root : "a" in then && (now.a !== then.a || now.b !== then.b));
/** Where all pools stand, now and a day ago. What the older ones hold comes from a reading that is at most so old; every one that is less than a
 *  day old, or is not in it, and what all of them cost now, this server reads itself. Without such a reading it reads all of it, and hands that on.
 *  `quick`: nothing is read. null: then there would be nothing to go by. */
async function standOf(most: number, quick = false): Promise<Stand | null> {
  const [cat, head, from] = await Promise.all([catalogue(), quick ? Infinity : headNow(), readingSince(most), recall()]), at = Date.now(), dayAgo = head - DAY;
  if (quick && !from) return null;
  const all = cat.living.filter((p) => !isEven(p)), older = new Map<PoolRow, number>();
  if (from) for (const p of all) { const i = bornBy(p, cat) > dayAgo ? undefined : from.place.get(shortOf(p)); if (i !== undefined) older.set(p, i); }
  // (of one that was opened since there is no price of a day ago)
  const rest = quick ? [] : all.filter((p) => !older.has(p)), before = rest.filter((p) => !((p.born ?? 0) > dayAgo)), v4 = before.filter(onManager), old = before.filter((p) => !onManager(p));
  // (with a reading these are a handful, and the list does not wait for a node that knows yesterday; without one they are all there is)
  const few = <T,>(read: Promise<T[]>): Promise<T[]> => (from ? read.catch(() => []) : read);
  const [own, price, dayRoots, dayOld] = await Promise.all([statesOf(rest), statesOf(quick ? [] : [...older.keys()], true), few(rootsAt(v4, dayAgo)), few(olderAt(old, dayAgo, true))]);
  // (Where the price of an older one has moved by more than a tenth since the reading somebody was there, and may have taken the money out: with
  // what it held then it could show billions. Those are asked for both, a few dozen of 6,000. Whoever waits for a first list waits only for those
  // that cost four times or a quarter of what they did: one or two)
  const far = most > HALF_HOUR ? 2 : 1.05; // (a price goes by the square of these)
  const stirred = [...older].filter(([p, i]) => {
    const n = price.get(p), { then } = rowAt(from!.rows, i);
    return !!n && "root" in n && "root" in then && !(n.root < then.root * far && n.root > then.root / far);
  }).map(([p]) => p), fresh = stirred.length ? await statesOf(stirred).catch(() => new Map<PoolRow, State>()) : new Map<PoolRow, State>();
  const day = new Map<PoolRow, State | null>(), now = new Map<PoolRow, State>(), was = new Map<PoolRow, State>(), opened = new Set<PoolRow>(), traded = new Set<PoolRow>();
  v4.forEach((p, i) => day.set(p, dayRoots[i] > 0 ? { root: dayRoots[i], liquidity: 0 } : null));
  old.forEach((p, i) => day.set(p, dayOld[i] ?? null));
  // A pool that was traded today: its price has moved since yesterday, or it was not there yet.
  for (const p of rest) {
    const s = own.get(p), then = day.get(p), first = then ?? (p.start ? { root: Number(BigInt(p.start)) / 2 ** 96, liquidity: 0 } : null);
    if (s) now.set(p, s);
    if (!then) opened.add(p);
    if (first) was.set(p, first);
    if (s && (!then || movedSince(then, s))) traded.add(p);
  }
  const read = from?.at ?? at, late = isLate(at, read);
  for (const [p, i] of older) {
    const r = rowAt(from!.rows, i), n = price.get(p);
    if (!n && late && !quick) continue; // (nobody says what it costs now, and what it cost hours ago is no answer)
    now.set(p, fresh.get(p) ?? (!n ? r.then : "root" in n && "root" in r.then ? { root: n.root, liquidity: r.then.liquidity } : n));
    if (r.was) was.set(p, r.was);
    if (r.opened && !late) opened.add(p);
    if (r.traded || (n && movedSince(r.then, rounded(n)))) traded.add(p);
  }
  const stand = standing({ at, read, quick, cat, now, was, opened, traded });
  // (a node can answer with nothing where there is something: of 8,700 pools 2 say nothing of now, and next to none that is older than a day looks
  // as if it had been opened since)
  const nearlyAll = (of: readonly PoolRow[], has: (p: PoolRow) => boolean) => of.filter(has).length * 10 >= of.length * 9;
  if (!from && cat.whole && nearlyAll(all, (p) => now.has(p)) && nearlyAll(all.filter((p) => bornBy(p, cat) <= dayAgo), (p) => !opened.has(p))) {
    reading = toReading(stand);
    behind(keepReading(reading).catch((e) => console.warn("[ink] pools not kept:", (e as Error)?.message)));
  }
  return stand;
}
/** What was yesterday's price then is about another time by now. */
const isLate = (now: number, read: number): boolean => now - read > 2 * HALF_HOUR;
/** What follows from where the pools stand and stood: which tokens are traded, and which of them may price others. */
function standing(of: Omit<Stand, "moved" | "hub" | "leads">): Stand {
  const { cat, now, traded } = of, dec = decimalsBy(cat), hub = new Set(cat.living.flatMap((p) => { const s = now.get(p); return s && inHub(p, s) ? [p.a, p.b] : []; }));
  // Which tokens may price others: those that people really trade. Where nobody has said how much, those with money behind
  // them whose own price moved today.
  const leads = (c: string, w: Worth): boolean => hub.has(c) || (heard.has(c) ? (volumeOf(c) ?? 0) >= 1_000 : w.depth >= 5_000 && (!w.pool || traded.has(w.pool)));
  const first = worthOf(cat.living, (p) => now.get(p), dec, { leads }), moved = new Set<string>();
  for (const p of traded) for (const c of [p.a, p.b]) if (!isEth(c) && first.has(c)) moved.add(c);
  return { ...of, hub, leads, moved: [...moved].sort((x, y) => first.get(y)!.depth - first.get(x)!.depth) };
}
/** What a token of today cost when it was first traded, as far as DexScreener has said it. */
const firstTrade = (t: string, w: Worth): number | null => { const d = dexOf(t); return firstPrice(d, w.usd, !!w.pool && d?.pool === idOf(w.pool)); };
/** The list out of that and of what DexScreener has said so far. */
function compose(of: Stand): Board {
  const { cat, now, was, opened, hub, leads } = of, dec = decimalsBy(cat), at = (p: PoolRow) => now.get(p), day = (p: PoolRow) => was.get(p), late = isLate(of.at, of.read);
  // The pool a token is really traded in. Where that is one whose price cannot be read here (an exchange of its own, or a
  // launch site's hook that keeps the money itself, so that the pool stands empty) its price is taken from there too.
  const { main, told } = toldBy(heardOf(heard.keys()), cat.living, at), worth = worthOf(cat.living, at, dec, { main, traded: of.traded, leads, known: told.size ? withEth(cat, at, dec, told) : undefined });
  const deep = new Map(cat.living.map((p) => { const s = now.get(p); return [p, s ? Math.max(deepOf(p, s, p.a, worth, dec), deepOf(p, s, p.b, worth, dec)) : 0] as const; }));
  let lines: Line[] = [];
  for (const t of of.moved) {
    const token = cat.token(t), w = worth.get(t);
    if (!token || !w || leftOut(token)) continue;
    const pool = w.pool;
    // (a token of today: against its first trade, and not at yesterday's price of ETH, when there was no such token yet)
    lines.push({ token, before: !pool ? null : opened.has(pool) ? firstTrade(t, w) ?? priceBy(t, worth, (p) => (p === pool ? was.get(p) : now.get(p)), dec) : late ? null : priceBy(t, worth, day, dec) });
  }
  if (lines.length > LIST) {
    const rows = lines.map((l) => { const w = worth.get(l.token.address)!, n = supplyOf(l.token); return { l, volume: volumeOf(l.token.address), born: l.token.born, depth: w.depth, cap: n === null ? null : n * w.usd }; });
    // (The coins that others are paid with stay in any case. What is traded in them is known only once all their pools were asked for, and that is
    // done for what stands on the list: left out as "not traded" they would never have been asked for, on this server and on every later one)
    const chosen = new Set<Line>(rows.filter((r) => hub.has(r.l.token.address)).slice(0, 60).map((r) => r.l));
    for (const r of [...sortMarket(rows, "new").slice(0, NEW), ...sortMarket(rows, "top").slice(0, 60), ...sortMarket(rows, "volume")]) if (chosen.size < LIST) chosen.add(r.l);
    lines = lines.filter((l) => chosen.has(l));
  }
  // (a pool that no list reads, because next to nothing was ever paid into it, is as good as empty, whatever DexScreener says of it)
  const asleep = lines.flatMap(({ token: { address: t } }) => (hub.has(t) ? [] : cat.poolsOf(t).filter((p) => !deep.has(p))));
  return { at: of.at, of, worth, lines, deep, thin: new Map([...asleep.map((p) => [idOf(p), 0] as const), ...[...deep].filter(([, d]) => d < THIN).map(([p, d]) => [idOf(p), d] as const)]), hot: [...pricedBy(worth, lines.map((l) => l.token.address))], several: inSeveral(of, deep), unheard: of.moved.filter((t) => { const h = heard.get(t); return !h || (!!h.d && aside(t, h.d, of)); }).length };
}

/** Those of the day's tokens that an ordinary answer tells too little of: the coins that others are paid with, what has money in two pools or more, and
 *  what was named with a pool on the side, which holds less than half of the token's deepest one. Each is a question of its own, so there is a limit:
 *  those come first that were never asked about, then those that were longest ago. (With the coins always in front and thirty places, they took half
 *  of them on 2026-12-25, and two of the busiest tokens stood on the list with half of their trades.) */
function inSeveral(of: Stand, deep: ReadonlyMap<PoolRow, number>): string[] {
  const holds = new Map<string, number>(), full = new Map<string, number>(), own = new Map<string, { id: string; d: number }>();
  for (const [p, d] of deep) {
    const id = idOf(p);
    holds.set(id, d);
    for (const c of [p.a, p.b]) { if (d >= 2_000) full.set(c, (full.get(c) ?? 0) + 1); if (d >= 500 && d > (own.get(c)?.d ?? 0)) own.set(c, { id, d }); }
  }
  const beside = (t: string): boolean => { const d = dexOf(t), o = own.get(t); return !!d && !!o && d.pool !== o.id && (holds.get(d.pool) ?? 0) < o.d / 2; }, last = (t: string): number => dexOf(t)?.whole ?? 0;
  return of.moved.filter((t) => of.hub.has(t) || (full.get(t) ?? 0) > 1 || beside(t)).sort((x, y) => last(x) - last(y) || Number(of.hub.has(y)) - Number(of.hub.has(x))).slice(0, 80);
}
/** The pools these tokens' prices hang on, down to ETH's own. */
function pricedBy(worth: ReadonlyMap<string, Worth>, tokens: Iterable<string>): Set<PoolRow> {
  const out = new Set<PoolRow>(), follow = (c: string, left = 6): void => { const t = c === ETH ? WETH : c, p = worth.get(t)?.pool; if (p && left > 0 && !out.has(p)) { out.add(p); follow(otherOf(p, t), left - 1); } };
  follow(WETH);
  for (const t of tokens) follow(t);
  return out;
}
/** Asks DexScreener about those of these tokens that it has not been asked about for ten minutes, unheard ones first. */
let listened = 0;
async function listenFor(moved: readonly string[]): Promise<string[]> {
  listened = Date.now();
  const ask = moved.filter(isDue).slice(0, 1_200).sort((x, y) => Number(heard.has(x)) - Number(heard.has(y)));
  if (Date.now() < deaf || !ask.length) return [];
  if (!(await askDex(ask))) { deaf = Date.now() + 60_000; console.warn("[ink] some volumes unread"); }
  return ask;
}
/** And then, with the list out, about all pools of those that have several. What came of it is kept for the next server, once
 *  in half an hour and only when next to nothing is missing: the first one kept stays. */
async function listenOn(asked: readonly string[]): Promise<void> {
  const b = board, slot = slotNow();
  if (!b) return;
  if (asked.length && Date.now() > deaf) {
    const ask = b.several.filter((t) => asked.includes(t)), on = new Set(b.lines.map((l) => l.token.address)), first = ask.filter((t) => dexOf(t)?.whole === undefined && (b.of.hub.has(t) || !on.has(t)));
    await askAll(ask);
    // (named with a pool on the side, where nobody trades, a token had no place on the list. And that nothing is missing any more is said at once)
    if (board === b && first.some((t) => dexOf(t)?.whole !== undefined && (b.of.hub.has(t) || (volumeOf(t) ?? 0) >= 1_000))) board = compose(b.of);
  }
  if (keptIn.dex === slot || b.unheard * 10 > b.of.moved.length || !b.of.cat.whole) return; // (what is kept first stays: not the few tokens of a list that is not whole)
  keptIn.dex = slot;
  await dexKept.put(`${slot}`, JSON.stringify({ at: Date.now(), of: b.of.moved.flatMap((t) => { const d = dexOf(t); return d ? [[t, d] as const] : []; }) }));
}
const listen = oneOf(90_000, async (): Promise<void> => {
  const asked = board ? await listenFor(board.of.moved) : [];
  if (!board || !asked.length) return;
  board = compose(board.of);
  behind(listenOn(asked));
});
/** A new board. The first list does not wait for DexScreener; later ones do, since the old one stands meanwhile. */
async function newBoard(most: number): Promise<Board> {
  const had = board?.of;
  let of = (await standOf(most))!;
  if (!of.moved.length && of.read < of.at) of = (await standOf(0))!; // (nothing is traded, or nobody knows what ETH costs: this server looks for itself)
  const first = !list, asked = first ? [] : await listenFor(of.moved);
  // (another one has been made since, while this one went on or was given up: the one stays whose pools were read last, and of the same reading
  // the one with the newer prices. The one that stood when this one was begun does not stay: it may have holes)
  if (board && board.of !== had && !board.of.quick && (board.of.read > of.read || (board.of.read === of.read && board.at > of.at))) return board;
  board = compose(of);
  behind((first ? listen() : listenOn(asked)).catch((e) => console.warn("[ink] volumes unread:", (e as Error)?.message)));
  return board;
}
/** For whoever waits for the first list: what was read of the older pools within the last day will do. */
const firstBoard = oneOf(90_000, () => newBoard(A_DAY));
/** Behind an answer. (Where Ink says nothing of yesterday it does so, too: that is asked for again ten minutes later.) */
let refused = 0;
const makeBoard = oneOf(90_000, async (): Promise<Board> => {
  if (Date.now() < refused) return newBoard(A_DAY);
  try { return await newBoard(HALF_HOUR); } catch (e) { if (!reading) throw e; refused = Date.now() + BOARD_MS; return newBoard(A_DAY); }
});
/** For a token's page on a server that has just started: anything of the last day will do, as it is. */
let before: Promise<void> | null = null;
const boardBefore = (): Promise<void> => (before ??= standOf(A_DAY, true).then((of) => { const made = of && compose(of); if (made?.worth.size) board ??= made; }).catch(unread).then(() => {})); // (without what ETH costs it is worth nothing)
let next = 0;
/** The board as it stands. A new one is made behind the answer after ten minutes, or after one when tokens were missing, and when half an hour has
 *  gone by since all pools were read; at once when what was launched since the site was built came too late for this one, and is there now. `all`: for the list or a search. Those do not go by a quick one, while a token's page takes little from it:
 *  for that it is made anew after an hour. */
async function theBoard(all = false): Promise<Board> {
  if (!board && !all) await boardBefore();
  const waited = !board || (all && board.of.quick), b = waited ? await firstBoard() : board!, since = (t: number) => Date.now() - t;
  const old = b.of.quick ? isLate(Date.now(), b.of.read) : (since(b.of.read) > HALF_HOUR && Date.now() > refused) || since(b.at) > (b.of.cat.whole ? BOARD_MS : knowsMore(b.of.cat) ? 0 : 60_000);
  const again = old ? makeBoard : !waited && all && Date.now() > deaf && (b.unheard > 0 || since(listened) > DEX_MS) ? listen : null;
  if (again && Date.now() > next) { next = Date.now() + 15_000; behind(again().catch((e: unknown) => console.warn("[ink] list unread:", (e as Error)?.message))); }
  return b;
}
const heardOf = (tokens: Iterable<string>): Map<string, Dex> => new Map([...tokens].flatMap((t) => { const d = dexOf(t); return d ? [[t, d] as const] : []; }));
/** What DexScreener says about where tokens trade, against the pools that can be read here. */
function toldBy(said: ReadonlyMap<string, Dex>, pools: readonly PoolRow[], at: (p: PoolRow) => State | undefined): { main: Map<string, string>; told: Map<string, Worth> } {
  const main = new Map<string, string>(), told = new Map<string, Worth>();
  if (!said.size) return { main, told };
  const byId = new Map(pools.map((p) => [idOf(p), p])), hub = new Set(pools.flatMap((p) => { const s = at(p); return s && inHub(p, s) ? [p.a, p.b] : []; }));
  for (const [t, d] of said) {
    if (hub.has(t)) continue;
    const p = byId.get(d.pool), s = p && at(p);
    if (s && (!("root" in s) || s.liquidity > 0)) main.set(t, d.pool);
    // (what it says of a pool that is empty, or that nobody trades in, is what somebody once paid there)
    else if (d.price && (d.volume ?? 0) > 0 && (d.liquidity ?? 0) >= 400 && !isEth(t)) told.set(t, { usd: d.price, depth: d.liquidity! / 2, pool: null });
  }
  return { main, told };
}
/** ETH and USDC beside them: `known` stands for the start of the whole thing. */
function withEth(cat: Catalogue, at: (p: PoolRow) => State | undefined, dec: (c: string) => number, told: Map<string, Worth>): Map<string, Worth> {
  const start = worthOf(cat.living, at, dec, { least: Infinity });
  return start.size ? new Map([...told, ...start]) : start;
}

/** The price of each pool at each of the last 24 full hours, as far as it is known by now. */
const hours = new Map<PoolRow, Map<number, number>>();
async function hourly(pools: readonly PoolRow[], head: number): Promise<number[]> {
  const last = Math.floor(head / 3_600), all = Array.from({ length: 24 }, (_, i) => last - 23 + i);
  await mapLimited(all, 6, async (h) => {
    const without = pools.filter((p) => onManager(p) && !hours.get(p)?.has(h));
    if (!without.length) return;
    const roots = await rootsAt(without, h * 3_600);
    without.forEach((p, i) => { const l = hours.get(p) ?? new Map<number, number>(); l.set(h, roots[i]); hours.set(p, l); });
  });
  for (const [p, l] of hours) for (const h of l.keys()) if (h < last - 24) { l.delete(h); if (!l.size) hours.delete(p); }
  return all;
}

interface List { at: number; of: Board; eth: number | null; rows: MarketRow[] }
let list: List | null = null, line: { at: number; of: Map<string, string> } = { at: 0, of: new Map() };
/** How many there are now of each of the list's tokens: read once for every stand. */
let counted: { of: Stand; done: Promise<void> } | null = null;
function countAll(b: Board): Promise<void> {
  if (counted?.of !== b.of) { counted = { of: b.of, done: readSupplies(b.lines.map((l) => l.token), HALF_HOUR).catch((e) => console.warn("[ink] supplies unread:", (e as Error)?.message)) }; behind(counted.done); }
  return counted.done;
}
const makeList = oneOf(40_000, async (): Promise<List> => {
  const began = Date.now();
  let b = await theBoard(true);
  // (the very first list: a moment for its volumes, never the time it takes when DexScreener is away)
  if (!list && b.unheard * 2 > b.of.moved.length) { await Promise.race([listen(), pause(2_500)]); b = board ?? b; }
  // (and for how many of each token there are: the numbers that came with the site are as old as its build)
  const counting = countAll(b), own = Date.now() - b.at < 5_000; // (its prices were read for this very list, and there is nothing newer)
  const [now, young] = await Promise.all([own ? b.of.now : statesOf(b.hot, true), own ? () => NOBODY : launchedSince(b), list ? null : Promise.race([counting, pause(1_500)]), list ? null : recallProofs()]), dec = decimalsBy(b.of.cat), at = (p: PoolRow) => now.get(p);
  const rows = b.lines.map((l) => { const t = l.token.address, price = priceBy(t, b.worth, at, dec); return lineOfList(l.token, price, l.before, b.worth.get(t)!); });
  const since = young((c) => priceBy(c, b.worth, at, dec) ?? b.worth.get(c)?.usd ?? null), made: List = { at: own ? b.at : Date.now(), of: b, eth: priceBy(WETH, b.worth, at, dec), rows: [...rows, ...since.rows] };
  if (list && list.at > began) return list;
  list = made;
  // (whether the first of them can be sold again is found out behind the answer: the next list knows)
  const trying = prove(toProve(b, made.rows, since), made.eth ?? 0);
  if (trying) behind(trying.catch((e) => console.warn("[ink] tokens not tried out:", (e as Error)?.message)));
  // the little price lines come after the list, never before it
  if (Date.now() - line.at > HALF_HOUR || line.of.size === 0) { line.at = Date.now(); behind(drawLines(b).catch((e) => console.warn("[ink] price lines unread:", (e as Error)?.message))); }
  return made;
});
/** Whether it is known where this token is traded: the pool that it is priced by is the one that DexScreener names, or that one is known to be
 *  all but empty (its maker has taken the money out), and the token's market is what is left. (While DexScreener refuses this server, for a token
 *  that nothing was heard of: a pool will do that runs nobody's program and takes a usual fee. What the token keeps there it keeps everywhere.) */
function tradedIn(t: string, worth: ReadonlyMap<string, Worth>, b?: Board): boolean {
  const p = worth.get(t)?.pool, d = dexOf(t);
  if (!p) return false;
  if (!d) return Date.now() < deaf && !heard.has(t) && !greedy(p) && (p.kind !== "v4" || BigInt(p.hooks || "0x0") === 0n);
  if (d.pool === idOf(p)) return true;
  const named = b?.of.cat.whole ? b.of.cat.poolsOf(t).find((x) => idOf(x) === d.pool) : undefined, left = named && b!.deep.get(named);
  if (!named) return false;
  return left === undefined ? (d.liquidity ?? 0) < THIN : left < THIN && b!.of.now.has(named);
}
const waysIn = (cat: Catalogue, t: string, at: (p: PoolRow) => State | undefined, worth: ReadonlyMap<string, Worth>): ReturnType<ToProve["ways"]> =>
  slightOnes(waysTo(t, cat.poolsOf(t).filter((p) => !!usable(p)), at, worth, decimalsBy(cat))).filter((x) => x.depth > 0).map((x) => ({ way: x.way, usd: x.depth, main: x.main }));
/** The first tokens of the list, by what is said to be traded in them, and those that something is known against, with the ways to each. (Not the coins that others are paid with.)
 *  Each is judged by the pool that it is traded in, or not yet: before that is known the deepest one can be a stranger's, opened for it with
 *  a fee that keeps nearly everything ($WSTRAT, 2026-12-25). No ways yet: it is looked at a minute later. */
function toProve(b: Board, rows: readonly MarketRow[], since: Young): ToProve[] {
  return [...rows].filter((r) => !b.of.hub.has(r.address)).sort((x, y) => (y.volume ?? -1) - (x.volume ?? -1)).filter((r, i) => i < PROVE_FIRST || lostIn(r.address) !== undefined)
    .map(({ address: t, born }) => ({ token: t, young: (born ?? 0) > Date.now() / 1_000 - 3_600, ways: since.ways(t) ?? (() => (tradedIn(t, b.worth, b) ? waysIn(b.of.cat, t, (p) => b.of.now.get(p), b.worth) : [])) }));
}
/** What is known against a token, as its line carries it. */
const against = (t: string): { back?: number } => { const back = lostIn(t); return back === undefined ? {} : { back }; };
/** What all its tokens are worth together. No figure where not even a ten-thousandth of it stands in the pool that makes the
 *  price, or in what is shown as its liquidity: a price times a supply costs nothing to make, and it would be the largest token
 *  of the chain. */
const capOf = (price: number | null, supply: number | null, w: Worth, stands: number | null): number | null => (price === null || supply === null || price * supply > 10_000 * Math.min(w.depth, stands ?? w.depth) ? null : price * supply);
function lineOfList(t: TokenRow, price: number | null, before: number | null, w: Worth): MarketRow {
  const d = dexOf(t.address), supply = supplyOf(t), depth = liquidityOf(t.address, w) ?? w.depth * 2;
  return { address: t.address, ...plain(t), price, change: price !== null && before ? (price / before - 1) * 100 : d?.change ?? null, volume: volumeOf(t.address), cap: capOf(price, supply, w, depth), depth, born: timeOfBlock(t.born), image: d?.image ?? null, line: line.of.get(t.address) ?? "", ...against(t.address) };
}
/** The tokens that were launched since the board was made, a minute ago for example, or that stood empty then: priced by the pools they came
 *  with, and the ways to them, which the board does not know (one that takes nearly all of the money is found out as soon as any other). */
interface Young { rows: MarketRow[]; ways: (token: string) => ToProve["ways"] | undefined }
const NOBODY: Young = { rows: [], ways: () => undefined };
async function launchedSince(b: Board): Promise<(coin: (c: string) => number | null) => Young> {
  // (New to a board is what has no line in it. That it knows a price says nothing: a launch that DexScreener names has one there as soon as the
  // volumes are looked up again, and one that had next to nothing behind it then can be the most traded of all by now.)
  const cat = await catalogue(), from = b.of.cat.head - 1_200, on = new Set(b.lines.map((l) => l.token.address));
  const isNew = (c: string) => !isEth(c) && !on.has(c) && ((cat.token(c)?.born ?? 0) > from || !b.worth.get(c)?.pool);
  const opened = cat.living.filter((p) => (p.born ?? 0) > from && (isNew(p.a) || isNew(p.b))).slice(-YOUNG), there = new Set(opened);
  if (!opened.length) return () => NOBODY;
  // (a token that slept and has another pool by now is priced by all that it has, not by the new one alone)
  const young = [...new Set(opened.flatMap((p) => [p.a, p.b]).filter(isNew))], pools = [...opened, ...new Set(young.flatMap((t) => cat.poolsOf(t).filter((p) => onManager(p) && !there.has(p)).slice(0, 12)))];
  const now = await statesOf(pools), dec = decimalsBy(cat), at = (p: PoolRow) => now.get(p);
  behind(figuresOf(young));
  return (usdOf) => {
    const known = new Map<string, Worth>();
    for (const c of [ETH, WETH, ...pools.flatMap((p) => [p.a, p.b])]) { const w = isNew(c) ? undefined : b.worth.get(c), usd = w && usdOf(c); if (w && usd) known.set(c, { usd, depth: w.depth, pool: null }); }
    if (!known.has(WETH)) return NOBODY;
    // (with as much behind it as a board asks for, standing(): whoever is here must not be gone with the next one)
    const enough = worthOf(pools, at, dec, { known, leads: b.of.leads }), { main, told } = toldBy(heardOf(young), pools, at);
    for (const [t, w] of told) known.set(t, w);
    const worth = worthOf(pools, at, dec, { known, main, traded: there, leads: b.of.leads }), ofAll = () => new Map([...b.worth, ...young.flatMap((t) => { const w = worth.get(t); return w ? [[t, w] as const] : []; })]);
    const ways = (t: string) => (isNew(t) && tradedIn(t, worth) ? () => waysIn(cat, t, at, ofAll()) : undefined);
    return { ways, rows: young.flatMap((t) => {
      const token = cat.token(t), w = worth.get(t), p = w?.pool;
      if (!token || !w || !enough.has(t) || leftOut(token)) return [];
      const start = p?.start ? rateOf(p, { root: Number(BigInt(p.start)) / 2 ** 96, liquidity: 0 }, t, dec) * (worth.get(otherOf(p, t))?.usd ?? 0) : 0;
      return [lineOfList(token, w.usd, (firstTrade(t, w) ?? start) || null, w)];
    }) };
  };
}
async function drawLines(b: Board): Promise<void> {
  const all = await hourly(b.hot, await headNow()), dec = decimalsBy(b.of.cat), of = new Map<string, string>(), slot = slotNow();
  for (const l of b.lines) {
    const t = l.token.address;
    of.set(t, lineOf(all.map((h) => priceBy(t, b.worth, (p) => { const root = hours.get(p)?.get(h); return root ? { root, liquidity: 0 } : undefined; }, dec) ?? 0)));
  }
  line = { at: Date.now(), of };
  if (keptIn.lines !== slot && b.of.cat.whole) { keptIn.lines = slot; await linesKept.put(`${slot}`, JSON.stringify({ at: line.at, of: [...of].filter(([, x]) => x) })); }
}

/** The last list from before a long sleep: better than none while Ink does not answer. */
let stale: List | null = null;
/** The list, at most half a minute old while somebody looks at it. `part`: a figure is missing that should be there, or what the pools hold was
 *  read hours ago. */
export async function inkMarket(): Promise<{ at: number; eth: number | null; rows: MarketRow[]; part: boolean }> {
  // (a server that has slept for hours begins anew: what it has heard of volumes is too old to be told)
  if (list && Date.now() - list.at > 3 * HALF_HOUR) { stale = list; heard.clear(); list = board = before = recalled = null; }
  const held = list, last = held ?? stale;
  let l = held;
  if (!held || held.of !== board || Date.now() - held.at > PRICE_MS) { const making = makeList(); if (last) behind(making); l = last ? (await Promise.race([making, pause(held ? 3_000 : 10_000)]).catch(() => null)) ?? last : await making; }
  return { at: l!.at, eth: l!.eth, rows: l!.rows.map((r) => (r.line ? r : { ...r, line: line.of.get(r.address) ?? "" })), part: l!.of.unheard > 0 || !l!.of.of.cat.whole || line.of.size === 0 || Date.now() - l!.at > 60_000 || isLate(l!.at, l!.of.of.read) };
}

// ------------------------------------------------------------------------------------------------- one token, or a search

/** These tokens' pools as they stand now, and what the coins on their other side are worth. */
async function priced(cat: Catalogue, tokens: readonly TokenRow[], perToken: number): Promise<{ worth: Map<string, Worth>; here: Map<string, number>; state: Map<PoolRow, State>; pools: Map<string, PoolRow[]>; dec: (c: string) => number; board: Board }> {
  let b = await theBoard();
  // (a quick board does not know what was launched after its reading. Seldom is a token paid with such a coin: then all pools are looked at first)
  const news = (c: string) => !isEth(c) && !b.worth.has(c) && (cat.token(c)?.born ?? 0) > b.of.read / 1_000 - timeOfBlock(3_600);
  if (b.of.quick && tokens.some((t) => cat.poolsOf(t.address).some((p) => news(otherOf(p, t.address))))) b = await theBoard(true).catch(() => b);
  const dec = decimalsBy(cat), pools = new Map<string, PoolRow[]>(), wanted = new Set(tokens.map((t) => t.address));
  // (a famous token has hundreds of pools: those opened since the board was made, the first ones first, and then the ones with money in
  // them. The new ones take half of the places at most: anybody can open sixty. And of those that nothing is known of a launch's own is the oldest)
  const deep = (p: PoolRow) => b.deep.get(p) ?? 0, known = b.of.quick ? b.of.read / 1_000 - timeOfBlock(3_600) : b.of.cat.head;
  for (const t of tokens) {
    const all = cat.poolsOf(t.address), young = new Set(all.filter((p) => (p.born ?? 0) > known && !b.deep.has(p)).slice(0, perToken >> 1));
    pools.set(t.address, [...young, ...all.filter((p) => !young.has(p)).sort((x, y) => deep(y) - deep(x))].slice(0, perToken));
  }
  const all = [...new Set([...pools.values()].flat())], others = new Set([ETH, WETH, ...all.flatMap((p) => [p.a, p.b])].filter((c) => !wanted.has(c))), hang = pricedBy(b.worth, others);
  for (const p of hang) for (const c of [p.a, p.b]) if (!wanted.has(c)) others.add(c);
  const [state] = await Promise.all([statesOf([...new Set([...all, ...hang])]), figuresOf([...wanted]), readSupplies(tokens, 60_000).catch(() => {})]), at = (p: PoolRow) => state.get(p);
  const coins = new Map<string, Worth>();
  for (const c of others) { const w = b.worth.get(c), usd = w && (w.pool && state.has(w.pool) ? priceBy(c, b.worth, at, dec) : w.usd); if (w && usd) coins.set(c, { ...w, usd }); }
  const { main, told } = toldBy(heardOf(wanted), all, at);
  for (const [t, w] of told) coins.set(t, w);
  const worth = worthOf(all, at, dec, { known: coins, least: 1, main, traded: b.of.traded, leads: b.of.leads });
  return { worth, here: new Map(all.flatMap((p) => { const s = at(p); return s ? [[idOf(p), Math.max(deepOf(p, s, p.a, worth, dec), deepOf(p, s, p.b, worth, dec))] as const] : []; })), state, pools, dec, board: b };
}

/** What is typed into the search, over every token there is. */
export async function inkSearch(q: string): Promise<MarketRow[]> {
  const text = q.trim(), byAddress = /^0x[0-9a-fA-F]{40}$/.test(text); let [cat] = await Promise.all([byAddress ? catalogue() : catalogue().then((c) => Promise.race([sleeping(c), pause(2_500).then(() => c)])), byAddress ? null : Promise.race([theBoard(true).catch(unread), pause(2_500)]), recallProofs()]);
  // (what a trap shows as its money counts for nothing: a copy of a known token does not come before that token)
  const real = (t: TokenRow, depth: number) => (lostIn(t.address) !== undefined ? 0 : depth);
  let found = byAddress ? [] : searchTokens(cat.all(), text, (t) => real(t, board ? board.worth.get(t.address)?.depth ?? 0 : cat.rank(t.address)), 24).filter((t) => !leftOut(t));
  if (byAddress) { const t = await tokenAt(text.toLowerCase()); found = t ? [t] : []; if (t) cat = await withOlder(cat, t.address).catch(() => cat); }
  if (!found.length) return [];
  const listed = new Map((list && Date.now() - list.at < 60_000 ? list.rows : []).map((r) => [r.address, r])), rest = found.filter((t) => !listed.has(t.address) && !cat.asleep(t.address).length); // (no price by a new pool alone, where the older ones did not read)
  const x = rest.length ? await priced(cat, rest, 12).catch(() => null) : null;
  // (one that was launched since the board has its place only now: by what was just read, or by its line on the list)
  const stands = (a: string) => x?.worth.get(a)?.depth ?? board?.worth.get(a)?.depth ?? (listed.get(a)?.depth ?? 0) / 2;
  if (!byAddress) found = searchTokens(found, text, (t) => real(t, stands(t.address)), 24);
  return found.map((t) => listed.get(t.address) ?? rowOf(t, x?.worth.get(t.address), x?.here));
}
/** (A price that nobody trades at, set in a pool of a few dollars, makes a token of billions out of nothing: not shown.) */
function rowOf(t: TokenRow, w: Worth | undefined, here?: ReadonlyMap<string, number>): MarketRow {
  const d = dexOf(t.address), supply = supplyOf(t), cap = w && supply !== null ? w.usd * supply : null, price = w && (cap === null || (d?.volume ?? 0) > 0 || cap <= 10_000 * w.depth) ? w.usd : null;
  const depth = liquidityOf(t.address, w, here) ?? (w && Number.isFinite(w.depth) ? w.depth * 2 : null);
  return { address: t.address, ...plain(t), price, change: d?.change ?? null, volume: volumeOf(t.address), cap: w ? capOf(price, supply, w, depth) : null, depth, born: t.born > 0 ? timeOfBlock(t.born) : null, image: d?.image ?? null, line: "", ...against(t.address) };
}
/** With everything that no list reads any more, for a search by name. That takes a second or two on a server that has just started, and nobody waits
 *  longer than five. */
const sleeping = (cat: Catalogue): Promise<Catalogue> => within(withSleepers(cat), 5_000).catch(() => cat);
/** A token by its address: also one whose first pool was opened a few seconds ago, one that nobody trades any more, and one that no pool was ever opened for. */
async function tokenAt(a: string, known?: Catalogue): Promise<TokenRow | null> {
  if (isEth(a)) return null;
  const its = async (cat: Catalogue) => (await withOlder(cat, a).catch(() => cat)).token(a);
  return (await its(known ?? (await catalogue()))) ?? (await its(await catalogue(8_000))) ?? (await namesOf([{ address: getAddress(a).toLowerCase(), born: 0 }]))[0] ?? null;
}

/** The exchange a pool belongs to, by its name. */
const placeOf = (p: PoolRow): string => PLACES[p.maker] ?? (p.kind === "v4" ? "Uniswap v4" : p.kind === "v3" || p.kind === "slip" ? "a v3 exchange" : V2_ROUTERS.find((r) => r.factory.toLowerCase() === p.maker)?.name ?? "a v2 exchange");
const PLACES: Record<string, string> = { [POOL_MANAGER.toLowerCase()]: "Uniswap v4", [V3_FACTORY]: "Uniswap v3", "0x6e4723a612831afb9f5b2a5ae22723c37aab9560": "Calamari", "0x04625b046c69577efc40e6c0bb83cdbafab5a55f": "Velodrome", "0x31832f2a97fd20664d76cc421207669b55ce4bc0": "Velodrome", "0x7660bf2adefc687c22906112ca323d60a00358cf": "Aero" };
/** Its trades are written down the way a pool of this kind writes them. */
const WRITES = { v4: "v4", v3: "v3", slip: "v3", v2: "v2", solid: "v2" } as const;
/** All a token's page needs to begin with. null = there is no such token. */
export async function inkTokenMarket(address: string): Promise<TokenMarket | null> {
  behind(theBoard()); // (asked for at once, beside the token itself)
  const a = address.toLowerCase(), older = (c: Catalogue) => withOlder(c, a).catch(() => { throw new Error("its older pools are not read yet"); }); // (one that the lists leave out)
  let cat = await older(await catalogue());
  const named = await tokenAt(a, cat);
  if (!named) return null;
  // (In no pool known here: launched a moment ago, or this server has just started and Ink's logs take their time. That it has none is said only
  // when everything was read: the page would say that it cannot be traded anywhere, and the CDN hand that to everybody for a minute. A page waits
  // fifteen seconds for its answer, and asks again five seconds after a no)
  if (!cat.token(a)) {
    const now = await lookedAt(4_000);
    if (now) cat = await older(now);
    if (!now || (!cat.token(a) && !cat.all1)) throw new Error("its pools are not read yet");
  }
  const t = cat.token(a) ?? named;
  const asked = Math.floor(Date.now() / 1000), { worth, here, state, pools, dec, board: by } = await priced(cat, [t], 60), own = pools.get(a) ?? [], at = (p: PoolRow) => state.get(p), eth = worth.get(WETH)?.usd ?? null;
  const w = worth.get(a), d = dexOf(a), late = isLate(Date.now(), by.of.read);
  // (yesterday's price, as long as it is about yesterday's; of one launched today its first trade, which may have been heard of only now)
  const before = late ? null : (w?.pool && by.of.opened.has(w.pool) ? firstTrade(a, w) : null) ?? by.lines.find((l) => l.token.address === a)?.before;
  const row: MarketRow = { ...rowOf(t, w, here), line: line.of.get(a) ?? "" };
  if (before && row.price !== null) row.change = (row.price / before - 1) * 100;
  // (which of them lead into next to nothing beside its own pool is said once it is known that it is really traded in that one)
  const found = waysTo(a, own.filter((p) => !!usable(p)), at, worth, dec), ways = tradedIn(a, worth, by) ? slightOnes(found) : found, offered = new Set(ways.map((x) => idOf(x.pool))), bare = new Set(ways.filter((x) => !(x.depth > 0)).map((x) => x.pool));
  const markets = own.flatMap((p) => {
    const c = otherOf(p, a), s = at(p), usd = worth.get(c)?.usd ?? 0;
    if (!s || !eth || !usd || (!by.worth.has(a) && !isEth(c) && !by.of.leads(c, worth.get(c)!))) return []; // (nor, for a token without a price, against a coin that nobody trades)
    const price = rateOf(p, s, a, dec) * usd, depth = price > 0 ? deepOf(p, s, c, worth, dec) : 0;
    if (w && !(price > w.usd * 0.6 && price < w.usd * 1.6)) return []; // (somebody's own idea of its price: no trade of the token's)
    if (depth < CRUMBS && idOf(p) !== d?.pool && !bare.has(p)) return []; // (the pool of a launch site that keeps the money itself stands empty, and is traded; so does one that nobody has bought from yet)
    const m: Market = { kind: WRITES[p.kind], at: p.kind === "v4" ? p.maker : p.at!, ...(p.kind === "v4" ? { id: idOf(p), ...(BigInt(p.hooks) ? { hook: p.hooks } : {}) } : {}), first: p.a === a, token: t.decimals, coin: dec(c), base: c, ...(isEth(c) ? {} : { rate: usd / eth }) };
    return [{ ...m, depth, symbol: isEth(c) ? "ETH" : plainName(cat.token(c)?.symbol ?? "?", 16), pool: idOf(p), fee: p.kind === "slip" || p.kind === "solid" ? null : p.fee, place: placeOf(p) }];
  });
  // the pool its price is told by comes first, then those that are bought in here, then the deepest
  const main = w?.pool ? idOf(w.pool) : d?.pool ?? "";
  markets.sort((x, y) => Number(y.pool === main) - Number(x.pool === main) || y.depth - x.depth);
  const shown = [...markets.slice(0, 1), ...markets.slice(1).filter((m) => offered.has(m.pool)), ...markets.slice(1).filter((m) => !offered.has(m.pool))].slice(0, 12);
  const loose = shown[0]?.hook ? await canBeReplaced(shown[0].hook) : false;
  const twin = twinOf(t, cat.all(), (x) => (lostIn(x.address) !== undefined ? 0 : x.address === a ? w?.depth ?? 0 : by.worth.get(x.address)?.depth ?? 0));
  return { at: asked - 1, row, decimals: t.decimals, supply: supplyOf(t), eth, ways: ways.map((x) => x.way), markets: loose ? [{ ...shown[0], loose }, ...shown.slice(1)] : shown, twin: twin && { address: twin.address, ...plain(twin), depth: by.worth.get(twin.address)!.depth * 2 } };
}
