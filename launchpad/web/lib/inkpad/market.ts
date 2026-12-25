// Every token on Ink, not only the ones launched here: what one costs, how much money stands behind it and which ways lead
// to it, worked out from the pools alone.
//
// Pure. Tested in scripts/inkpad-market.test.mjs. The pools and their state are read in lib/inkpad/server/market.ts.
import { keccak256, type Address } from "viem";
import { houseAt, type House } from "./swap/houses";
import { ETH, WETH, type Hop, type Route } from "./swap/route";
import type { Market } from "./swap/rows";
import { POOL_MANAGER } from "./swap/sim";
import { houseOf, TO_COIN, USDC, wayBy, wayThrough, wayToCoin, type Pool } from "./swap/ways";

export type PoolKind = "v4" | "v3" | "v2" | "solid" | "slip";
/** A pool as the catalogue has it. Addresses in small letters; ETH itself is ETH. */
export interface PoolRow {
  kind: PoolKind; /** the pool manager or the factory it was opened at */ maker: string; a: string; b: string; fee: number; spacing: number; hooks: string;
  /** a pool that has an address of its own */ at?: string; /** the block it was opened in */ born?: number; /** where its price stood then (the root, in 96 bits) */ start?: string;
}
/** What stands in it now: the root of b per a (the smallest units) and its liquidity, or the two amounts. */
export type State = { root: number; liquidity: number } | { a: number; b: number };
export interface TokenRow { address: string; symbol: string; name: string; decimals: number; /** whole tokens; null = not read */ supply: number | null; /** the block of its first pool */ born: number }

export { timeOfBlock } from "./nodes";
/** The factory whose v3 pools Uniswap's router uses. */
export const V3_FACTORY = "0x640887a9ba3a9c53ed27d0f7e8246a4f933f3424";
const MANAGER = POOL_MANAGER.toLowerCase(), HUB = "0xe449e013004db4a5681e9622ca10c5ba0ea610cc", usdc = USDC.toLowerCase();
export const isEth = (coin: string): boolean => coin === ETH || coin === WETH;
export const otherOf = (p: PoolRow, coin: string): string => (p.a === coin ? p.b : p.a);

const ofHub = (p: PoolRow) => p.hooks === HUB && p.maker === MANAGER;
/** One of the hub's own pools with money in it: where the dollars, bitcoin and the stocks are really traded. */
export const inHub = (p: PoolRow, s: State): boolean => ofHub(p) && "root" in s && s.liquidity > 0;

const ids = new WeakMap<PoolRow, string>(), wide = (x: string) => x.slice(2).padStart(64, "0"), wordOf = (n: number) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, "0");
/** A pool's own number (v4) or address. (The number is a hash: worked out once for each of the thousands, and put together
 *  by hand, since the library's way looks at every address anew.) */
export function idOf(p: PoolRow): string {
  let id = p.at ?? ids.get(p);
  if (!id) ids.set(p, (id = keccak256(`0x${wide(p.a)}${wide(p.b)}${wordOf(p.fee)}${wordOf(p.spacing)}${wide(p.hooks)}`)));
  return id;
}
/** As the trade engine wants it; null when none of its routers serves this pool. */
export function usable(p: PoolRow): Pool | null {
  const a = p.a as Address, b = p.b as Address;
  if (p.kind === "v4") {
    const house = p.maker === MANAGER ? undefined : houseAt(p.maker);
    return p.maker === MANAGER || house ? { v: 4, key: { currency0: a, currency1: b, fee: p.fee, tickSpacing: p.spacing, hooks: p.hooks as Address }, ...(house ? { house } : {}) } : null;
  }
  if (p.kind === "v3") return p.maker === V3_FACTORY ? { v: 3, pool: p.at as Address, a, b, fee: p.fee } : null;
  return p.kind === "v2" ? { v: 2, pair: p.at as Address, a, b, factory: p.maker as Address } : null;
}

/** One `coin` in the pool's other coin, in whole units. 0 = it has no price. */
export function rateOf(p: PoolRow, s: State, coin: string, decimals: (c: string) => number): number {
  const raw = "root" in s ? s.root * s.root : s.a > 0 ? s.b / s.a : 0, first = coin === p.a;
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  return (first ? raw : 1 / raw) * 10 ** (decimals(coin) - decimals(otherOf(p, coin)));
}
/** How much of `coin` stands in it, in whole units (in a v3 or v4 pool: as deep as it is at the present price). */
export function standsOf(p: PoolRow, s: State, coin: string, decimals: (c: string) => number): number {
  const first = coin === p.a, raw = "root" in s ? (s.root > 0 ? (first ? s.liquidity / s.root : s.liquidity * s.root) : 0) : first ? s.a : s.b;
  return Number.isFinite(raw) ? raw / 10 ** decimals(coin) : 0;
}

/** Dollars: a pool with less than this in it says nothing about a token. */
export const THIN = 50;
/** What a token is worth in dollars, by the pool with the most money in it. `pool` null = told from elsewhere. */
export interface Worth { usd: number; /** dollars standing on the other side of that pool; never more than can leave through its coin */ depth: number; pool: PoolRow | null }
/** How much one could get out of a pool against one of its coins, in dollars. */
export const deepOf = (p: PoolRow, s: State, coin: string, worth: ReadonlyMap<string, Worth>, decimals: (c: string) => number): number => { const w = worth.get(coin); return w ? Math.min(w.depth, standsOf(p, s, coin, decimals) * w.usd) : 0; };
/** Every token that is worth something, from the coins everybody takes outwards, the deepest pool first. A pool against a
 *  coin that nobody pays for makes nothing worth anything, whatever amounts stand in it: that is why the depth is handed down.
 *  `main`: the pool a token is known to trade in. A pool with all its money at one price looks deeper than it is, and a
 *  price set there by anybody would otherwise stand for the token's. Only where next to nothing stands in that pool does
 *  another one count, of those in `traded` (today). For the same reason the dollars, bitcoin and the stocks are priced by the
 *  hub's pools and by no others. `known`: what some coins are worth already.
 *  `leads`: whether a token may price others. One that nobody trades, with a pool that only looks deep and one against every
 *  known coin, otherwise makes up a price for all of them. (ETH, the dollar and the hub's coins always may.) */
export function worthOf(pools: readonly PoolRow[], state: (p: PoolRow) => State | undefined, decimals: (c: string) => number, o: { main?: ReadonlyMap<string, string>; traded?: ReadonlySet<PoolRow>; least?: number; known?: ReadonlyMap<string, Worth>; leads?: (coin: string, w: Worth) => boolean } = {}): Map<string, Worth> {
  const worth = new Map<string, Worth>(o.known), by = new Map<string, [PoolRow, State][]>(), least = o.least ?? 200;
  const hubbed = new Set<string>();
  let hub: [PoolRow, State] | null = null, most = 0;
  for (const p of pools) {
    const s = state(p);
    if (!s) continue;
    if (inHub(p, s)) { hubbed.add(p.a); hubbed.add(p.b); }
    for (const c of [p.a, p.b]) { const l = by.get(c); if (l) l.push([p, s]); else by.set(c, [[p, s]]); }
    if (ofHub(p) && (p.a === usdc || p.b === usdc) && (p.a === WETH || p.b === WETH)) { const d = standsOf(p, s, usdc, decimals); if (d > most) { most = d; hub = [p, s]; } }
  }
  if (!worth.has(WETH)) {
    const eth = hub ? rateOf(hub[0], hub[1], WETH, decimals) : 0;
    if (!hub || !(eth > 0)) return worth; // (what ETH costs did not read: nothing has a price in dollars)
    worth.set(WETH, { usd: eth, depth: Infinity, pool: hub[0] }); worth.set(ETH, { usd: eth, depth: Infinity, pool: null }); worth.set(usdc, { usd: 1, depth: most, pool: hub[0] });
  }
  type Lead = { t: string; depth: number; p: PoolRow; s: State };
  const next: Lead[] = []; // (a heap: the deepest on top)
  const put = (x: Lead) => { let i = next.push(x) - 1; while (i > 0) { const up = (i - 1) >> 1; if (next[up].depth >= x.depth) break; next[i] = next[up]; i = up; } next[i] = x; };
  const take = (): Lead | undefined => {
    const top = next[0], x = next.pop();
    if (!next.length || !x) return top;
    for (let i = 0; ; ) { let c = 2 * i + 1; if (c + 1 < next.length && next[c + 1].depth > next[c].depth) c++; if (c >= next.length || next[c].depth <= x.depth) { next[i] = x; return top; } next[i] = next[c]; i = c; }
  };
  const start = new Set(worth.keys());
  for (const second of o.main?.size ? [false, true] : [false]) {
    const spread = (c: string) => { if (o.leads && !isEth(c) && c !== usdc && !hubbed.has(c) && !o.leads(c, worth.get(c)!)) return; for (const [p, s] of by.get(c) ?? []) { const t = otherOf(p, c), own = o.main?.get(t); if (worth.has(t) || (hubbed.has(t) ? !ofHub(p) : own && own !== idOf(p) && !(second && o.traded?.has(p)))) continue; const depth = deepOf(p, s, c, worth, decimals); if (depth >= (own && !second ? THIN : least)) put({ t, depth, p, s }); } };
    for (const [c, w] of [...worth]) if (start.has(c) || w.depth >= 2_000) spread(c);
    for (let x = take(); x; x = take()) {
      if (worth.has(x.t)) continue;
      const usd = rateOf(x.p, x.s, x.t, decimals) * worth.get(otherOf(x.p, x.t))!.usd;
      if (!(usd > 0)) continue;
      worth.set(x.t, { usd, depth: x.depth, pool: x.p });
      if (x.depth >= 2_000) spread(x.t);
    }
  }
  return worth;
}
/** The same tokens' prices out of other readings of the same pools (a minute later, a day before). */
export function priceBy(token: string, worth: ReadonlyMap<string, Worth>, state: (p: PoolRow) => State | undefined, decimals: (c: string) => number, left = 6): number | null {
  if (token === usdc) return 1;
  const coin = token === ETH ? WETH : token, w = worth.get(coin), p = w?.pool, s = p && state(p);
  if (w && !p) return w.usd; // (told from elsewhere)
  if (!p || !s || left <= 0) return null;
  const r = rateOf(p, s, coin, decimals), c = r > 0 ? priceBy(otherOf(p, coin), worth, state, decimals, left - 1) : null;
  return c === null ? null : r * c;
}

/** From ETH to a coin that tokens are paired with: the known ways first (Uniswap's), else through the pool that prices it. Every
 *  pool of it is of the one `house`: a router goes through no other. */
export function hopsTo(coin: string, worth: ReadonlyMap<string, Worth>, left = 2, house?: House): readonly Hop[] | null {
  if (isEth(coin)) return [];
  const known = house ? null : wayToCoin(coin as Address);
  if (known && known.via === "uni") return known.hops;
  const p = worth.get(coin)?.pool, use = p && usable(p);
  if (!p || !use || use.v === 2 || left <= 0 || houseOf(use) !== house) return null;
  const before = hopsTo(otherOf(p, coin), worth, left - 1, house);
  return before && !before.some((h) => coinsIn(h).includes(coin)) ? [...before, use.v === 4 ? { v: 4, key: use.key } : use] : null;
}
const coinsIn = (h: Hop): string[] => (h.v === 4 ? [h.key.currency0, h.key.currency1] : [h.a, h.b]).map((c) => c.toLowerCase());

/** A pool whose own fee is more than a tenth of every trade: opened by somebody who waits for a buyer to be sent there. It stands
 *  behind every other pool, however much money it shows, so that a few of them cannot push a token's good way off the list. (It
 *  is not left out: whoever holds the token may have no other way to sell it.) */
export const greedy = (p: PoolRow): boolean => (p.kind === "v4" || p.kind === "v3") && p.fee > 100_000 && p.fee < 8_388_608;
/** A pool that no program of somebody's has a say in, and whose fee is an ordinary one. */
const plainPool = (p: PoolRow): boolean => !greedy(p) && (p.kind === "v3" || p.kind === "v2" || (p.kind === "v4" && BigInt(p.hooks || "0x0") === 0n));
/** Whether a v4 pool in which nobody has traded for a day is still read with every list. Nearly every launch leaves unsold supply standing at its last
 *  price for good: that looks deep, and nobody has paid for it. (A quarter of the 4,200 pools of the two and a half days up to 2026-12-25 slept like that,
 *  1,900 more came every day, and every list read them all.) What people have really paid shows in how far the price has come from where the pool
 *  was opened. Read on is what holds a fifth of `enough` of that (smallest units of each coin that others are paid with); a pool without anybody's
 *  program and with an ordinary fee that holds `enough` at its price: it may have been filled at the market's; against any other token, what has
 *  moved at all; and in any case the hub's pools and this site's own (`ours`: their hooks). */
export function staysAwake(p: PoolRow, s: { root: number; liquidity: number }, enough: ReadonlyMap<string, number>, ours: ReadonlySet<string> = new Set()): boolean {
  if (!(s.liquidity > 0 && s.root > 0)) return false;
  if (ofHub(p) || ours.has(p.hooks)) return true;
  const from = Number(BigInt(p.start || "0")) / 2 ** 96, a = enough.get(p.a), b = enough.get(p.b);
  if (!a && !b) return plainPool(p) || !(Math.abs(s.root / from - 1) <= 0.005);
  const [at, paid] = a ? [s.liquidity / s.root / a, (s.liquidity * Math.abs(1 / s.root - 1 / from)) / a] : [(s.liquidity * s.root) / b!, (s.liquidity * Math.abs(s.root - from)) / b!];
  return paid >= 0.2 || (plainPool(p) && at >= 1);
}
/** Dollars: what stands in a token's pools is no market when it is less than this. */
export const CRUMBS = 25;
/** The ways worth trying for a token: the pool it is traded in first (`main`), then the deepest. Whether one of them really buys and
 *  sells is played through on the chain afterwards (lib/inkpad/swap/tried.ts).
 *  A handful of dollars at one price looks deeper than a real market, and anybody can open ten such pools for any token. So two of
 *  them are never crowded out: the pool the token is traded in, and the deepest one without anybody's program in it.
 *  A launch that nobody has bought yet holds nothing at its present price: its whole supply lies right beside it, where the first buy
 *  gets to it. (A thousand of the day's three thousand pools stood like that on 2026-12-25, and the site said that no exchange had one
 *  for them.) A pool that everybody has left looks the same. Which of the two it is, the test trade tells: where a token has no market
 *  worth the name, the first three of those are tried as well, with a `depth` of 0. */
export function waysTo(token: string, pools: readonly PoolRow[], state: (p: PoolRow) => State | undefined, worth: ReadonlyMap<string, Worth>, decimals: (c: string) => number, most = 6): { way: Route; pool: PoolRow; depth: number; main: boolean }[] {
  const t = token.toLowerCase(), home = worth.get(t)?.pool ?? null, out: { way: Route; pool: PoolRow; depth: number; main: boolean }[] = [], bare: typeof out = [];
  const coin = wayToCoin(t as Address);
  for (const p of pools) {
    if (p.a !== t && p.b !== t) continue;
    const s = state(p), use = usable(p), c = otherOf(p, t);
    if (!s || !use) continue;
    const depth = deepOf(p, s, c, worth, decimals), into = depth > 0 ? out : bare;
    if (into === bare && !("root" in s && s.root > 0)) continue;
    let way = wayThrough(t as Address, use);
    if (!way && use.v !== 2) { const lead = hopsTo(c, worth, 2, houseOf(use)); if (lead?.length && !lead.some((h) => coinsIn(h).includes(t))) way = wayBy(t as Address, lead, use); }
    // (a coin that is itself one of the steps: its own way is known, and no pool of it says it better)
    if (way && !coin) into.push({ way, pool: p, depth, main: !!home && p.maker === home.maker && idOf(p) === idOf(home) });
  }
  if (coin && home) out.push({ way: coin, pool: home, depth: worth.get(t)!.depth, main: true });
  if (out.every((x) => x.depth < CRUMBS)) out.push(...bare.slice(0, 3));
  out.sort((x, y) => Number(greedy(x.pool)) - Number(greedy(y.pool)) || Number(y.main) - Number(x.main) || y.depth - x.depth);
  const first = [out.find((x) => x.main), out.find((x) => !x.main && plainPool(x.pool))], kept = [...first.filter((x) => !!x), ...out.filter((x) => !first.includes(x))].slice(0, most);
  return out.filter((x) => kept.includes(x));
}
/** The same ways, with a mark on those into a pool that holds less than a tenth of what the token's own one does. Where the own pool keeps most of a trade
 *  they are bait: a copy of $I/ACC, second on the list by volume on 2026-12-25, paid a thousandth back out of its own pool with $54,000 in it, and 83% out of
 *  one with a few dollars and a fee of 10%. What is bought there can be sold nowhere else. (No marks where the own pool has a fixed fee that keeps nearly
 *  everything, nor on a pool that was there before it, or may have been, as all that came with this site: anybody can open a dear pool for any token later,
 *  put money in and trade there with himself until it is named as the one the token is traded in. That says nothing about the token.) */
export function slightOnes(ways: ReturnType<typeof waysTo>): ReturnType<typeof waysTo> {
  const own = ways.find((x) => x.main && !greedy(x.pool));
  return ways.map((x) => (own && x !== own && x.way.via === "uni" && x.depth * 10 < own.depth && (x.pool.born ?? -1) >= (own.pool.born ?? 0) ? { ...x, way: { ...x.way, slight: true } } : x));
}

// ------------------------------------------------------------------------------------------------------------- the list

/** One line of the token list, as it travels. Money in dollars; null = not known. */
export interface MarketRow {
  address: string; symbol: string; name: string; price: number | null; change: number | null; volume: number | null; cap: number | null; depth: number | null;
  /** unix seconds of its first pool */ born: number | null; image: string | null; /** the last day in 24 steps: "A" the lowest, "z" the highest */ line: string;
  /** a trap: this part of the money, 0 to 1, came back from a small buy and the sale right after it (server/proof.ts). Left out where nothing
   *  is known against it */ back?: number;
}
export type MarketSort = "volume" | "new" | "top";
/** A line without its labels, numbers cut to what is shown: a few hundred of them travel at a time. */
export type PackedRow = [address: string, symbol: string, name: string, price: number | null, change: number | null, volume: number | null, cap: number | null, depth: number | null, born: number | null, image: string | null, line: string, back?: number];
const cut = (v: number | null, digits: number) => (v === null || !Number.isFinite(v) ? null : Number(v.toPrecision(digits)));
export const packRow = (r: MarketRow): PackedRow => [r.address, r.symbol, r.name === r.symbol ? "" : r.name, cut(r.price, 6), cut(r.change, 4), cut(r.volume, 4), cut(r.cap, 5), cut(r.depth, 4), r.born, r.image, r.line, ...(r.back === undefined ? [] : [cut(r.back, 2) ?? 0]) as [number?]];
export const openRow = ([address, symbol, name, price, change, volume, cap, depth, born, image, line, back]: PackedRow): MarketRow => ({ address, symbol, name: name || symbol, price, change, volume, cap, depth, born, image, line, ...(typeof back === "number" ? { back } : {}) });

/** All a token's page needs to begin with (GET /api/ink-market/<address>). */
export interface TokenMarket {
  /** the second its pools were read */ at: number; row: MarketRow; decimals: number; supply: number | null; /** one ETH in dollars */ eth: number | null;
  /** the ways worth trying, the deepest pool first */ ways: Route[];
  /** where it is traded, its main pool first: what is needed to read the trades and to name the place. `fee` in millionths, null = not known. */
  markets: (Market & { depth: number; symbol: string; pool: string; fee: number | null; place: string; /** whoever controls the pool's own program can put another one in its place */ loose?: boolean })[];
  /** another token with the same ticker that far more money stands behind */ twin: { address: string; symbol: string; name: string; depth: number } | null;
}

/** A name somebody else chose. No line breaks, no letters that turn the text around, no pictures, and not a page long. */
export function plainName(raw: string, most: number): string {
  const s = String(raw ?? "").normalize("NFKC").replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\u{1F3FB}-\u{1F3FF}\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufe00-\ufe0f\u20e3\ufeff\p{Cc}\p{Co}\p{Cn}]/gu, "").replace(/\s+/g, " ").trim();
  const all = [...s];
  return all.length > most ? `${all.slice(0, most - 1).join("").trimEnd()}…` : s;
}
const SITE = /\b[a-z0-9-]{2,}\.(com|net|org|xyz|io|app|site|online|top|club|live|vip|claims?|finance|link|gg|cc|info|pro|lol|fun|tech|dev|network|exchange)\b/i;
/** A "name" that sends people somewhere: bait. Such a token is found by its own address only. (The address of a website alone
 *  is no bait: many projects are called that, "Inkubator.Tech", and so is Amazon's stock.) */
export const isBait = (text: string): boolean => /https?:|www\.|t\.me|claim.{0,20}(at|on|reward|airdrop)|visit /i.test(text) || (SITE.test(text) && /claim|airdrop|reward|bonus|gift|voucher|redeem/i.test(text));
/** What the list and the search leave out: bait, ETH in its token form (it is ETH, and every trade here is paid in ETH), and whatever
 *  else goes by ETH's own names, which can only be a copy of it. */
export const leftOut = (t: { address: string; symbol: string; name: string }): boolean => isEth(t.address) || [t.symbol, t.name].some((s) => isBait(s) || /^(?:w?eth|(?:wrapped ?)?eth(?:er(?:eum)?)?)$/.test(typable(s)));

/** The order of the list. By market cap only what has some money behind it: a price times a supply costs nothing to make. A trap stands
 *  behind everything else in all of them, whatever volume it shows. */
export function sortMarket<T extends Pick<MarketRow, "volume" | "born" | "cap" | "depth" | "back">>(rows: readonly T[], sort: MarketSort): T[] {
  const n = (v: number | null) => (v === null || !Number.isFinite(v) ? -1 : v), real = (r: T) => n(r.depth) >= 5_000 && n(r.volume) >= 100, trap = (a: T, b: T) => Number(a.back !== undefined) - Number(b.back !== undefined);
  if (sort === "new") return [...rows].sort((a, b) => trap(a, b) || n(b.born) - n(a.born));
  if (sort === "top") return [...rows].sort((a, b) => trap(a, b) || Number(real(b)) - Number(real(a)) || n(b.cap) - n(a.cap));
  return [...rows].sort((a, b) => trap(a, b) || n(b.volume) - n(a.volume) || n(b.depth) - n(a.depth));
}
/** What stands beside a trap in the list, and what that means. */
export const trapWords = (back: number): { short: string; long: string } => { const p = back < 0.001 ? "nothing" : `${back < 0.0995 ? Number((back * 100).toFixed(1)) : Math.round(back * 100)}%`; return { short: p === "nothing" ? "Sells for nothing" : `Sells for ${p}`, long: `A test buy and the sale right after it brought back ${p === "nothing" ? "next to nothing" : `${p} of the money`}.` }; };

/** 24 prices as 24 letters. "" when there is nothing to draw. */
export function lineOf(prices: readonly number[]): string {
  const l = prices.filter((x) => x > 0 && Number.isFinite(x));
  if (l.length < 2) return "";
  const lo = Math.min(...l), hi = Math.max(...l);
  if (hi / lo < 1.0005) return "";
  return l.map((x) => String.fromCharCode(65 + Math.round(((Math.log(x) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))) * 57))).join("");
}
/** Back to heights from 0 to 1. */
export const heightsOf = (line: string): number[] => [...line].map((c) => Math.min(1, Math.max(0, (c.charCodeAt(0) - 65) / 57)));

/** The dollar price a token of today is counted from: its first trade, worked out of DexScreener's price and 24 h change.
 *  null: its figures are missing or about another price than `usd`, the one that was read here. `same`: they are about the very pool that this one
 *  was read from, and may be older: that first trade stays what it was, however far the price has gone since. */
export const firstPrice = (d: { price: number | null; change: number | null } | null, usd: number, same = false): number | null =>
  (d?.price && d.change !== null && d.change > -99.99 && (same || (usd > d.price / 2 && usd < d.price * 2)) ? d.price / (1 + d.change / 100) : null);

const PICTURE = /^https:\/\/cdn\.dexscreener\.com\/cms\/images\/[\w-]+$/;
/** A token's picture where DexScreener keeps it, without a size. null = none, or one from anywhere else. */
export const pictureOf = (raw: string | null | undefined): string | null => { const u = String(raw ?? "").split("?")[0]; return PICTURE.test(u) ? u : null; };
/** The same as it is handed out: 64, 128 and 256 points wide, and in no other width (96 and 200 were refused, 2026-12-23). */
export const pictureAt = (src: string, points: number): string => { const n = points <= 64 ? 64 : points <= 128 ? 128 : 256; return `${src}?width=${n}&height=${n}&fit=crop&quality=95&format=auto`; };
export const isPicture = (src: string | null | undefined): src is string => PICTURE.test(String(src ?? ""));
/** What was typed or pasted into the search, as it is looked for: a whole address counts by itself, also inside a link. */
export const queryOf = (raw: string): string => { const q = raw.trim().toLowerCase().replace(/^\$/, ""); return /0x[0-9a-f]{40}(?![0-9a-f])/.exec(q)?.[0] ?? q.slice(0, 60); };
/** What people type for a coin whose own ticker carries a letter no keyboard has (USD₮0). */
const typable = (s: string) => s.toLowerCase().replace(/\u20ae/g, "t");
/** The token most people mean by this ticker, when that is another one: at least five times the money behind it, and not
 *  just a few dollars. */
export function twinOf<T extends { symbol: string; address: string }>(t: T, all: Iterable<T>, depth: (t: T) => number): T | null {
  const s = typable(t.symbol), least = Math.max(5_000, 5 * depth(t));
  let best: T | null = null, most = least;
  if (s) for (const x of all) { if (x.address === t.address || x.symbol.length > 24 || typable(x.symbol) !== s) continue; const d = depth(x); if (d >= most) { most = d; best = x; } }
  return best;
}
/** The best matches for what was typed. A hundred tokens carry the ticker of a famous one, so the money behind a token counts
 *  as much as how well it matches: a whole ticker beats a part of one unless ten times as much stands behind the other. */
export function searchTokens<T extends { symbol: string; name: string; address: string }>(rows: Iterable<T>, query: string, depth: (t: T) => number, most = 30): T[] {
  const q = typable(queryOf(query));
  if (q.length < 1) return [];
  const byAddress = /^0x[0-9a-f]{3,40}$/.test(q), hits: { t: T; r: number }[] = [];
  for (const t of rows) {
    const s = typable(t.symbol), n = typable(t.name);
    const r = byAddress ? (t.address.toLowerCase().startsWith(q) ? 0 : -1) : s === q || n === q ? 0 : s.startsWith(q) ? 1 : n.startsWith(q) ? 2 : q.length > 1 && s.includes(q) ? 3 : q.length > 1 && n.includes(q) ? 4 : -1;
    if (r >= 0) hits.push({ t, r: Math.log10(1 + Math.min(1e9, Math.max(0, depth(t)))) - r * 0.7 });
  }
  return hits.sort((x, y) => y.r - x.r).slice(0, most).map((h) => h.t);
}
