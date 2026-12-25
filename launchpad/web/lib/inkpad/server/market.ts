import "server-only";
// The market of all of Ink as the terminal shows it. Prices, the day's change, market caps and the little price lines are the
// chain's own, read out of the pools; the day's volume (which would take every trade of the day) and the pictures come from
// DexScreener. A figure that did not read is null and the page shows "-".
//
// Three speeds, so that a visitor never waits for the slow part: which tokens belong in the list and what they did a day ago
// (every ten minutes), what they cost now (every half minute: one small question), everything else on demand. What DexScreener
// says comes in behind all of them: without it the list is as long and has its prices, only its volumes are "-".
import { getAddress, parseAbi } from "viem";
import { CRUMBS, pictureOf, deepOf, firstPrice, idOf, inHub, isEth, lineOf, otherOf, plainName, leftOut, priceBy, rateOf, searchTokens, sortMarket, THIN, timeOfBlock, twinOf, usable, V3_FACTORY, waysTo, worthOf, type MarketRow, type PoolRow, type State, type TokenMarket, type TokenRow, type Worth } from "../market";
import { ETH, WETH } from "../swap/route";
import { POOL_MANAGER } from "../swap/sim";
import type { Market } from "../swap/rows";
import { V2_ROUTERS } from "../swap/ways";
import { within } from "../../within";
import { behind } from "../../server/behind";
import { mapLimited } from "../../server/cache";
import { rateLimit } from "../../server/comments";
import { catalogue, knowsMore, lookedAt, namesOf, type Catalogue } from "./catalogue";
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

const LIST = 900, NEW = 200, BOARD_MS = 600_000, PRICE_MS = 25_000;
/** What the chain alone says of every pool that holds something, now and a day ago. */
interface Stand { cat: Catalogue; now: Map<PoolRow, State>; was: Map<PoolRow, State>; /** within the day: its first price stands for yesterday's */ opened: Set<PoolRow>; traded: Set<PoolRow>; /** every token traded or launched today, the deepest first */ moved: string[]; /** the coins of the hub's own pools */ hub: ReadonlySet<string>; leads: (coin: string, w: Worth) => boolean }
interface Line { token: TokenRow; before: number | null }
interface Board { at: number; of: Stand; worth: Map<string, Worth>; lines: Line[]; /** the pools their prices hang on */ hot: PoolRow[]; /** the money in every living pool, in dollars */ deep: Map<PoolRow, number>; /** those with next to none, by their number */ thin: Map<string, number>; /** those that are asked about in all their pools */ several: string[]; /** how many DexScreener has not been heard about */ unheard: number }
let board: Board | null = null;
const decimalsBy = (cat: Catalogue) => (c: string): number => (c === ETH ? 18 : cat.token(c)?.decimals ?? 18);

async function standNow(): Promise<Stand> {
  const [cat, head] = await Promise.all([catalogue(), headNow(), recall()]), dec = decimalsBy(cat), v4 = cat.living.filter(onManager), old = cat.living.filter((p) => !onManager(p) && !isEven(p));
  const [now, dayRoots, dayOld] = await Promise.all([statesOf(cat.living), rootsAt(v4, head - DAY), olderAt(old, head - DAY, true)]), was = new Map<PoolRow, State>(), opened = new Set<PoolRow>(), traded = new Set<PoolRow>();
  // A pool that was traded today: its price has moved since yesterday, or it was not there yet.
  const see = (p: PoolRow, then: State | null): void => {
    const s = now.get(p), first = then || !p.start ? then : { root: Number(BigInt(p.start)) / 2 ** 96, liquidity: 0 };
    if (!then) opened.add(p);
    if (first) was.set(p, first);
    if (s && (!then || ("root" in s ? "root" in then && s.root !== then.root : "a" in then && (s.a !== then.a || s.b !== then.b)))) traded.add(p);
  };
  v4.forEach((p, i) => see(p, dayRoots[i] > 0 ? { root: dayRoots[i], liquidity: 0 } : null));
  old.forEach((p, i) => see(p, dayOld[i]));
  const hub = new Set(cat.living.flatMap((p) => { const s = now.get(p); return s && inHub(p, s) ? [p.a, p.b] : []; }));
  // Which tokens may price others: those that people really trade. Where nobody has said how much, those with money behind
  // them whose own price moved today.
  const leads = (c: string, w: Worth): boolean => hub.has(c) || (heard.has(c) ? (volumeOf(c) ?? 0) >= 1_000 : w.depth >= 5_000 && (!w.pool || traded.has(w.pool)));
  const first = worthOf(cat.living, (p) => now.get(p), dec, { leads }), moved = new Set<string>();
  for (const p of traded) for (const c of [p.a, p.b]) if (!isEth(c) && first.has(c)) moved.add(c);
  return { cat, now, was, opened, traded, hub, leads, moved: [...moved].sort((x, y) => first.get(y)!.depth - first.get(x)!.depth) };
}
/** The list out of that and of what DexScreener has said so far. */
function compose(of: Stand): Board {
  const { cat, now, was, opened, hub, leads } = of, dec = decimalsBy(cat), at = (p: PoolRow) => now.get(p), day = (p: PoolRow) => was.get(p);
  // The pool a token is really traded in. Where that is one whose price cannot be read here (an exchange of its own, or a
  // launch site's hook that keeps the money itself, so that the pool stands empty) its price is taken from there too.
  const { main, told } = toldBy(new Map([...heard.keys()].flatMap((t) => { const d = dexOf(t); return d ? [[t, d] as const] : []; })), cat.living, at), worth = worthOf(cat.living, at, dec, { main, traded: of.traded, leads, known: told.size ? withEth(cat, at, dec, told) : undefined });
  const deep = new Map(cat.living.map((p) => { const s = now.get(p); return [p, s ? Math.max(deepOf(p, s, p.a, worth, dec), deepOf(p, s, p.b, worth, dec)) : 0] as const; }));
  let lines: Line[] = [];
  for (const t of of.moved) {
    const token = cat.token(t), w = worth.get(t);
    if (!token || !w || leftOut(token)) continue;
    const pool = w.pool;
    // (a token of today: against its first trade, and not at yesterday's price of ETH, when there was no such token yet)
    lines.push({ token, before: !pool ? null : opened.has(pool) ? firstPrice(dexOf(t), w.usd) ?? priceBy(t, worth, (p) => (p === pool ? was.get(p) : now.get(p)), dec) : priceBy(t, worth, day, dec) });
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
  return { at: Date.now(), of, worth, lines, deep, thin: new Map([...asleep.map((p) => [idOf(p), 0] as const), ...[...deep].filter(([, d]) => d < THIN).map(([p, d]) => [idOf(p), d] as const)]), hot: [...pricedBy(worth, lines.map((l) => l.token.address))], several: inSeveral(of, deep), unheard: of.moved.filter((t) => { const h = heard.get(t); return !h || (!!h.d && aside(t, h.d, of)); }).length };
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
async function listenFor(moved: readonly string[]): Promise<string[]> {
  const ask = moved.filter(isDue).slice(0, 1_200).sort((x, y) => Number(heard.has(x)) - Number(heard.has(y)));
  if (Date.now() < deaf || !ask.length) return [];
  if (!(await askDex(ask))) { deaf = Date.now() + 60_000; console.warn("[ink] some volumes unread"); }
  return ask;
}
/** And then, with the list out, about all pools of those that have several. What came of it is kept for the next server, once
 *  in half an hour and only when next to nothing is missing: the first one kept stays. */
async function listenOn(asked: readonly string[]): Promise<void> {
  const b = board, slot = slotNow();
  if (!b || !asked.length) return;
  if (Date.now() > deaf) {
    const ask = b.several.filter((t) => asked.includes(t)), on = new Set(b.lines.map((l) => l.token.address)), first = ask.filter((t) => dexOf(t)?.whole === undefined && (b.of.hub.has(t) || !on.has(t)));
    await askAll(ask);
    // (named with a pool on the side, where nobody trades, a token had no place on the list. And that nothing is missing any more is said at once)
    if (board === b && first.some((t) => dexOf(t)?.whole !== undefined && (b.of.hub.has(t) || (volumeOf(t) ?? 0) >= 1_000))) board = { ...compose(b.of), at: b.at };
  }
  if (keptIn.dex === slot || b.unheard * 10 > b.of.moved.length) return;
  keptIn.dex = slot;
  await dexKept.put(`${slot}`, JSON.stringify({ at: Date.now(), of: b.of.moved.flatMap((t) => { const d = dexOf(t); return d ? [[t, d] as const] : []; }) }));
}
const listen = oneOf(90_000, async (): Promise<void> => {
  const asked = board ? await listenFor(board.of.moved) : [];
  if (!board || !asked.length) return;
  board = { ...compose(board.of), at: board.at };
  behind(listenOn(asked));
});
/** How many of the list's tokens there are now is being read. */
let counted: Promise<void> = Promise.resolve();
/** A new board. The first one of all does not wait for DexScreener; later ones do, since the old one stands meanwhile. */
const makeBoard = oneOf(90_000, async (): Promise<Board> => {
  const began = Date.now(), of = await standNow(), first = !board, asked = first ? [] : await listenFor(of.moved);
  if (board && board.at > began) return board; // (this one was given up, and another has been made since)
  board = compose(of);
  behind(first ? listen() : listenOn(asked));
  counted = readSupplies(board.lines.map((l) => l.token), HALF_HOUR).catch((e) => console.warn("[ink] supplies unread:", (e as Error)?.message));
  behind(counted);
  return board;
});
let next = 0;
/** The board as it stands. A new one is made behind the answer after ten minutes, or after one when something was missing (at once, when that has been
 *  read since). */
async function theBoard(): Promise<Board> {
  if (!board) return makeBoard();
  const again = Date.now() - board.at > (board.of.cat.whole ? BOARD_MS : knowsMore(board.of.cat) ? 0 : 60_000) ? makeBoard : board.unheard > 0 && Date.now() > deaf ? listen : null;
  if (again && Date.now() > next) { next = Date.now() + 15_000; behind(again().catch((e: unknown) => console.warn("[ink] list unread:", (e as Error)?.message))); }
  return board;
}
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
const makeList = oneOf(40_000, async (): Promise<List> => {
  const began = Date.now();
  let b = await theBoard();
  // (the very first list: a moment for its volumes, never the time it takes when DexScreener is away)
  if (!list && b.unheard * 2 > b.of.moved.length) { await Promise.race([listen(), pause(2_500)]); b = board ?? b; }
  // (and for how many of each token there are: the numbers that came with the site are as old as its build)
  const [now, young] = await Promise.all([statesOf(b.hot, true), launchedSince(b), list ? null : Promise.race([counted, pause(1_500)]), list ? null : recallProofs()]), dec = decimalsBy(b.of.cat), at = (p: PoolRow) => now.get(p);
  const rows = b.lines.map((l) => { const t = l.token.address, price = priceBy(t, b.worth, at, dec); return lineOfList(l.token, price, l.before, b.worth.get(t)!); });
  const made: List = { at: Date.now(), of: b, eth: priceBy(WETH, b.worth, at, dec), rows: [...rows, ...young((c) => priceBy(c, b.worth, at, dec) ?? b.worth.get(c)?.usd ?? null)] };
  if (list && list.at > began) return list;
  list = made;
  // (whether the first of them can be sold again is found out behind the answer: the next list knows)
  const trying = prove(toProve(b, made.rows), made.eth ?? 0);
  if (trying) behind(trying.catch((e) => console.warn("[ink] tokens not tried out:", (e as Error)?.message)));
  // the little price lines come after the list, never before it
  if (Date.now() - line.at > 600_000 || line.of.size === 0) { line.at = Date.now(); behind(drawLines(b).catch((e) => console.warn("[ink] price lines unread:", (e as Error)?.message))); }
  return made;
});
/** The first tokens of the list, by what is said to be traded in them, with the ways to each. (Not the coins that others are paid with.) */
function toProve(b: Board, rows: readonly MarketRow[]): ToProve[] {
  const dec = decimalsBy(b.of.cat), at = (p: PoolRow) => b.of.now.get(p);
  return [...rows].filter((r) => !b.of.hub.has(r.address)).sort((x, y) => (y.volume ?? -1) - (x.volume ?? -1)).slice(0, PROVE_FIRST)
    .map(({ address: t }) => ({ token: t, ways: () => waysTo(t, b.of.cat.poolsOf(t).filter((p) => !!usable(p)), at, b.worth, dec).filter((x) => x.depth > 0).map((x) => ({ way: x.way, usd: x.depth, main: x.main })) }));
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
/** The tokens that were launched since the board was made, a minute ago for example: priced by the pools they came with. */
async function launchedSince(b: Board): Promise<(coin: (c: string) => number | null) => MarketRow[]> {
  const cat = await catalogue(), old = b.of.cat, isNew = (c: string) => !isEth(c) && !old.token(c);
  const pools = cat.head > old.head ? cat.living.filter((p) => (p.born ?? 0) > old.head && (isNew(p.a) || isNew(p.b))).slice(-NEW) : [];
  if (!pools.length) return () => [];
  const now = await statesOf(pools), dec = decimalsBy(cat), at = (p: PoolRow) => now.get(p), young = [...new Set(pools.flatMap((p) => [p.a, p.b]).filter(isNew))];
  behind(figuresOf(young));
  return (usdOf) => {
    const known = new Map<string, Worth>();
    for (const c of [ETH, WETH, ...pools.flatMap((p) => [p.a, p.b])]) { const w = isNew(c) ? undefined : b.worth.get(c), usd = w && usdOf(c); if (w && usd) known.set(c, { usd, depth: w.depth, pool: null }); }
    if (!known.has(WETH)) return [];
    const worth = worthOf(pools, at, dec, { known, leads: b.of.leads });
    return young.flatMap((t) => {
      const token = cat.token(t), w = worth.get(t), p = w?.pool;
      if (!token || !w || leftOut(token)) return [];
      const start = p?.start ? rateOf(p, { root: Number(BigInt(p.start)) / 2 ** 96, liquidity: 0 }, t, dec) * (worth.get(otherOf(p, t))?.usd ?? 0) : 0;
      return [lineOfList(token, w.usd, start || null, w)];
    });
  };
}
async function drawLines(b: Board): Promise<void> {
  const all = await hourly(b.hot, await headNow()), dec = decimalsBy(b.of.cat), of = new Map<string, string>(), slot = slotNow();
  for (const l of b.lines) {
    const t = l.token.address;
    of.set(t, lineOf(all.map((h) => priceBy(t, b.worth, (p) => { const root = hours.get(p)?.get(h); return root ? { root, liquidity: 0 } : undefined; }, dec) ?? 0)));
  }
  line = { at: Date.now(), of };
  if (keptIn.lines !== slot) { keptIn.lines = slot; await linesKept.put(`${slot}`, JSON.stringify({ at: line.at, of: [...of].filter(([, x]) => x) })); }
}

/** The list, at most half a minute old while somebody looks at it. `part`: a figure is missing that should be there. */
export async function inkMarket(): Promise<{ at: number; eth: number | null; rows: MarketRow[]; part: boolean }> {
  const held = list;
  let l = held;
  if (!held || held.of !== board || Date.now() - held.at > PRICE_MS) { const making = makeList(); if (held) behind(making); l = held ? (await Promise.race([making, pause(3_000)]).catch(() => null)) ?? held : await making; }
  return { at: l!.at, eth: l!.eth, rows: l!.rows.map((r) => (r.line ? r : { ...r, line: line.of.get(r.address) ?? "" })), part: l!.of.unheard > 0 || !l!.of.of.cat.whole || line.of.size === 0 || Date.now() - l!.at > 60_000 };
}

// ------------------------------------------------------------------------------------------------- one token, or a search

/** These tokens' pools as they stand now, and what the coins on their other side are worth. */
async function priced(cat: Catalogue, tokens: readonly TokenRow[], perToken: number): Promise<{ worth: Map<string, Worth>; here: Map<string, number>; state: Map<PoolRow, State>; pools: Map<string, PoolRow[]>; dec: (c: string) => number; board: Board }> {
  const b = await theBoard(), dec = decimalsBy(cat), pools = new Map<string, PoolRow[]>(), wanted = new Set(tokens.map((t) => t.address));
  // (a famous token has hundreds of pools: the ones with money in them, and those opened since the board was made. Among those that nothing is
  // known of the first ones first: a launch's own pool is the oldest, and anybody can open sixty empty ones after it)
  const seen = (p: PoolRow) => b.deep.get(p) ?? ((p.born ?? 0) > b.of.cat.head ? 1e9 : 0);
  for (const t of tokens) pools.set(t.address, [...cat.poolsOf(t.address)].sort((x, y) => seen(y) - seen(x)).slice(0, perToken));
  const all = [...new Set([...pools.values()].flat())], others = new Set([ETH, WETH, ...all.flatMap((p) => [p.a, p.b])].filter((c) => !wanted.has(c))), hang = pricedBy(b.worth, others);
  for (const p of hang) for (const c of [p.a, p.b]) if (!wanted.has(c)) others.add(c);
  const [state] = await Promise.all([statesOf([...new Set([...all, ...hang])]), figuresOf([...wanted]), readSupplies(tokens, 60_000).catch(() => {})]), at = (p: PoolRow) => state.get(p);
  const coins = new Map<string, Worth>();
  for (const c of others) { const w = b.worth.get(c), usd = w && (w.pool && state.has(w.pool) ? priceBy(c, b.worth, at, dec) : w.usd); if (w && usd) coins.set(c, { ...w, usd }); }
  const { main, told } = toldBy(new Map([...wanted].flatMap((t) => { const d = dexOf(t); return d ? [[t, d] as const] : []; })), all, at);
  for (const [t, w] of told) coins.set(t, w);
  const worth = worthOf(all, at, dec, { known: coins, least: 1, main, traded: b.of.traded, leads: b.of.leads });
  return { worth, here: new Map(all.flatMap((p) => { const s = at(p); return s ? [[idOf(p), Math.max(deepOf(p, s, p.a, worth, dec), deepOf(p, s, p.b, worth, dec))] as const] : []; })), state, pools, dec, board: b };
}

/** What is typed into the search, over every token there is. */
export async function inkSearch(q: string): Promise<MarketRow[]> {
  const cat = await catalogue(), text = q.trim();
  // (what a trap shows as its money counts for nothing: a copy of a known token does not come before that token)
  let found = searchTokens(cat.all(), text, (t) => (lostIn(t.address) !== undefined ? 0 : board ? board.worth.get(t.address)?.depth ?? 0 : cat.rank(t.address)), 24);
  if (/^0x[0-9a-fA-F]{40}$/.test(text)) { const t = await tokenAt(text.toLowerCase()); found = t ? [t] : []; }
  else found = found.filter((t) => !leftOut(t));
  if (!found.length) return [];
  const listed = new Map((list && Date.now() - list.at < 60_000 ? list.rows : []).map((r) => [r.address, r])), rest = found.filter((t) => !listed.has(t.address));
  const x = rest.length ? await priced(cat, rest, 12).catch(() => null) : null;
  return found.map((t) => listed.get(t.address) ?? rowOf(t, x?.worth.get(t.address), x?.here));
}
/** (A price that nobody trades at, set in a pool of a few dollars, makes a token of billions out of nothing: not shown.) */
function rowOf(t: TokenRow, w: Worth | undefined, here?: ReadonlyMap<string, number>): MarketRow {
  const d = dexOf(t.address), supply = supplyOf(t), cap = w && supply !== null ? w.usd * supply : null, price = w && (cap === null || (d?.volume ?? 0) > 0 || cap <= 10_000 * w.depth) ? w.usd : null;
  const depth = liquidityOf(t.address, w, here) ?? (w && Number.isFinite(w.depth) ? w.depth * 2 : null);
  return { address: t.address, ...plain(t), price, change: d?.change ?? null, volume: volumeOf(t.address), cap: w ? capOf(price, supply, w, depth) : null, depth, born: t.born > 0 ? timeOfBlock(t.born) : null, image: d?.image ?? null, line: "", ...against(t.address) };
}
/** A token by its address: also one whose first pool was opened a few seconds ago, and one that no pool was ever opened for. */
async function tokenAt(a: string): Promise<TokenRow | null> {
  if (isEth(a)) return null;
  return (await catalogue()).token(a) ?? (await catalogue(8_000)).token(a) ?? (await namesOf([{ address: getAddress(a).toLowerCase(), born: 0 }]))[0] ?? null;
}

/** The exchange a pool belongs to, by its name. */
const placeOf = (p: PoolRow): string => PLACES[p.maker] ?? (p.kind === "v4" ? "Uniswap v4" : p.kind === "v3" || p.kind === "slip" ? "a v3 exchange" : V2_ROUTERS.find((r) => r.factory.toLowerCase() === p.maker)?.name ?? "a v2 exchange");
const PLACES: Record<string, string> = { [POOL_MANAGER.toLowerCase()]: "Uniswap v4", [V3_FACTORY]: "Uniswap v3", "0x6e4723a612831afb9f5b2a5ae22723c37aab9560": "Calamari", "0x04625b046c69577efc40e6c0bb83cdbafab5a55f": "Velodrome", "0x31832f2a97fd20664d76cc421207669b55ce4bc0": "Velodrome", "0x7660bf2adefc687c22906112ca323d60a00358cf": "Aero" };
/** Its trades are written down the way a pool of this kind writes them. */
const WRITES = { v4: "v4", v3: "v3", slip: "v3", v2: "v2", solid: "v2" } as const;
/** All a token's page needs to begin with. null = there is no such token. */
export async function inkTokenMarket(address: string): Promise<TokenMarket | null> {
  const a = address.toLowerCase(), t = await tokenAt(a); let cat = await catalogue();
  if (!t) return null;
  // (In no pool known here: launched a moment ago, or this server has just started and Ink's logs take their time. That it has none is said only
  // when everything was read: the page would say that it cannot be traded anywhere, and the CDN hand that to everybody for a minute. A page waits
  // fifteen seconds for its answer, and asks again five seconds after a no)
  if (!cat.token(a)) {
    const now = await lookedAt(4_000);
    if (now) cat = now;
    if (!now || (!cat.token(a) && !cat.all1)) throw new Error("its pools are not read yet");
  }
  const asked = Math.floor(Date.now() / 1000), { worth, here, state, pools, dec, board: by } = await priced(cat, [t], 60), own = pools.get(a) ?? [], at = (p: PoolRow) => state.get(p), eth = worth.get(WETH)?.usd ?? null;
  const w = worth.get(a), d = dexOf(a), before = by.lines.find((l) => l.token.address === a)?.before;
  const row: MarketRow = { ...rowOf(t, w, here), line: line.of.get(a) ?? "" };
  if (before && row.price !== null) row.change = (row.price / before - 1) * 100;
  const ways = waysTo(a, own.filter((p) => !!usable(p)), at, worth, dec), offered = new Set(ways.map((x) => idOf(x.pool))), bare = new Set(ways.filter((x) => !(x.depth > 0)).map((x) => x.pool));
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
