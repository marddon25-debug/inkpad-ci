import "server-only";
// The market of all of Ink as the terminal shows it. Prices, the day's change, market caps and the little price lines are the
// chain's own, read out of the pools; the day's volume (which would take every trade of the day) and the pictures come from
// DexScreener. A figure that did not read is null and the page shows "-".
//
// Three speeds, so that a visitor never waits for the slow part: which tokens belong in the list and what they did a day ago
// (every ten minutes), what they cost now (every half minute: one small question), everything else on demand.
import { getAddress } from "viem";
import { pictureOf, deepOf, firstPrice, idOf, inHub, isEth, lineOf, otherOf, plainName, isBait, priceBy, rateOf, searchTokens, sortMarket, timeOfBlock, twinOf, usable, V3_FACTORY, waysTo, worthOf, type MarketRow, type PoolRow, type State, type TokenMarket, type TokenRow, type Worth } from "../market";
import { ETH, WETH } from "../swap/route";
import { POOL_MANAGER } from "../swap/sim";
import type { Market } from "../swap/rows";
import { V2_ROUTERS } from "../swap/ways";
import { mapLimited } from "../../server/cache";
import { catalogue, namesOf, type Catalogue } from "./catalogue";
import { keepFor } from "./keep";
import { headNow, liquidityAt, olderAt, rootsAt } from "./poolState";

const DAY = 86_400, MANAGER = POOL_MANAGER.toLowerCase();
const onManager = (p: PoolRow) => p.kind === "v4" && p.maker === MANAGER;
const plain = (t: TokenRow) => ({ symbol: plainName(t.symbol, 16) || "?", name: plainName(t.name, 32) });
const oneOf = <T>(work: () => Promise<T>) => { let now: Promise<T> | null = null; return () => (now ??= work().finally(() => { now = null; })); };

/** What stands in these pools, now or at a block before. */
async function statesOf(pools: readonly PoolRow[], block?: number): Promise<Map<PoolRow, State>> {
  const v4 = pools.filter(onManager), old = pools.filter((p) => p.kind === "v2" || p.kind === "v3"), out = new Map<PoolRow, State>();
  const [roots, liquid, rest] = await Promise.all([rootsAt(v4, block), liquidityAt(v4, block), olderAt(old, block)]);
  v4.forEach((p, i) => { if (roots[i] > 0) out.set(p, { root: roots[i], liquidity: liquid[i] }); });
  old.forEach((p, i) => { const s = rest[i]; if (s) out.set(p, s); });
  return out;
}

// ------------------------------------------------------------------------------------------------- volumes and pictures

interface Dex { /** the pool it takes for the token's own */ pool: string; price: number | null; volume: number | null; liquidity: number | null; change: number | null; image: string | null }
interface DexPair { pairAddress?: string; priceUsd?: string; baseToken?: { address?: string }; volume?: { h24?: number }; liquidity?: { usd?: number }; priceChange?: { h24?: number }; info?: { imageUrl?: string } }
const DEX_MS = 600_000, dexKept = keepFor("figures"), num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
let dex: { at: number; of: Map<string, Dex> } | null = null;
async function askDex(tokens: readonly string[], out = new Map<string, Dex>(dex?.of)): Promise<Map<string, Dex>> {
  const parts: string[][] = [];
  let no = 0;
  for (let i = 0; i < tokens.length; i += 30) parts.push(tokens.slice(i, i + 30));
  await mapLimited(parts, 4, async (part) => {
    const said = await fetch(`https://api.dexscreener.com/tokens/v1/ink/${part.join(",")}`, { cache: "no-store", signal: AbortSignal.timeout(6_000) }).then((r) => (r.ok ? (r.json() as Promise<DexPair[]>) : null)).catch(() => null);
    if (!Array.isArray(said)) { no++; return; } // (over its limit for a moment: what it said last time stands)
    for (const t of part) out.delete(t);
    for (const p of said) {
      const t = p.baseToken?.address?.toLowerCase(), image = p.info?.imageUrl;
      if (t && p.pairAddress) out.set(t, { pool: p.pairAddress.toLowerCase(), price: num(Number(p.priceUsd || NaN)), volume: num(p.volume?.h24) ?? 0, liquidity: num(p.liquidity?.usd), change: num(p.priceChange?.h24), image: pictureOf(image) });
    }
  });
  if (no * 2 > parts.length) throw new Error(`${no} of ${parts.length} questions refused`);
  return out;
}
/** Asked every ten minutes. When it does not answer, its last answer of the last hour and a half stands. */
async function figures(tokens: readonly string[]): Promise<Map<string, Dex> | null> {
  if (dex && Date.now() - dex.at < DEX_MS) return dex.of;
  const slot = Math.floor(Date.now() / 1_800_000);
  try {
    const of = await askDex(tokens);
    dex = { at: Date.now(), of };
    void dexKept.put(`${slot}`, JSON.stringify([...of]));
    return of;
  } catch (e) {
    console.warn("[ink] volumes unread:", (e as Error)?.message);
    if (dex && Date.now() - dex.at < 5_400_000) return dex.of;
    for (const s of [slot, slot - 1, slot - 2]) { const text = await dexKept.get(`${s}`); if (text) { dex = { at: Date.now() - DEX_MS + 60_000, of: new Map(JSON.parse(text)) }; return dex.of; } }
    return null;
  }
}

/** The same for a few tokens that are not in the list: asked once, and again after ten minutes. Nobody waits long for it. */
const aside = new Map<string, { at: number; d: Dex | null }>();
async function figuresOf(tokens: readonly string[]): Promise<(t: string) => Dex | null> {
  const old = tokens.filter((t) => !dex?.of.has(t) && Date.now() - (aside.get(t)?.at ?? 0) > DEX_MS).slice(0, 30);
  if (old.length) {
    const got = await Promise.race([askDex(old, new Map()), new Promise<null>((r) => setTimeout(() => r(null), 1_500))]).catch(() => null);
    if (got) { if (aside.size > 3_000) aside.clear(); for (const t of old) aside.set(t, { at: Date.now(), d: got.get(t) ?? null }); }
  }
  return (t) => dex?.of.get(t) ?? aside.get(t)?.d ?? null;
}

// ------------------------------------------------------------------------------------------------------------- the list

const LIST = 320, NEW = 90, BOARD_MS = 600_000, PRICE_MS = 25_000;
interface Line { token: TokenRow; before: number | null; dex: Dex | null; born: number }
interface Board { at: number; cat: Catalogue; worth: Map<string, Worth>; lines: Line[]; /** the pools their prices hang on */ hot: PoolRow[]; /** the money in every living pool, in dollars */ deep: Map<PoolRow, number>; volumes: boolean }
let board: Board | null = null;
const decimalsBy = (cat: Catalogue) => (c: string): number => (c === ETH ? 18 : cat.token(c)?.decimals ?? 18);

const makeBoard = oneOf(async (): Promise<Board> => {
  const [cat, head] = await Promise.all([catalogue(), headNow()]), dec = decimalsBy(cat), own = cat.living.filter(onManager);
  const [now, dayRoots] = await Promise.all([statesOf(cat.living), rootsAt(own, head - DAY)]);
  const was = new Map<PoolRow, State>(), opened = new Set<PoolRow>(); // (opened within the day: its first price stands for yesterday's)
  own.forEach((p, i) => { const s = now.get(p) as { liquidity: number } | undefined, root = dayRoots[i] || (p.start ? Number(BigInt(p.start)) / 2 ** 96 : 0); if (!dayRoots[i]) opened.add(p); if (s && root > 0) was.set(p, { root, liquidity: s.liquidity }); });
  const at = (p: PoolRow) => now.get(p), first = worthOf(cat.living, at, dec);
  // Who has been traded today: every token with a pool whose price has moved since yesterday (or since it opened). The
  // older kinds of pools are asked about in any case, there are few.
  const moved = new Set<string>();
  for (const p of cat.living) { const a = now.get(p), b = was.get(p); if (a && (!("root" in a) || !onManager(p) || (b && "root" in b && a.root !== b.root))) for (const c of [p.a, p.b]) if (!isEth(c) && first.has(c)) moved.add(c); }
  const asked = [...moved].sort((x, y) => first.get(y)!.depth - first.get(x)!.depth).slice(0, 750), said = await figures(asked);
  // The pool a token is really traded in. Where that is one whose price cannot be read here (an exchange of its own, or a
  // launch site's hook that keeps the money itself, so that the pool stands empty) its price is taken from there too.
  const { main, told } = toldBy(said, cat.living, at), worth = worthOf(cat.living, at, dec, { main, known: told.size ? withEth(cat, at, dec, told) : undefined }), day = (p: PoolRow) => was.get(p);
  const deep = new Map(cat.living.map((p) => { const s = now.get(p); return [p, s ? Math.max(deepOf(p, s, p.a, worth, dec), deepOf(p, s, p.b, worth, dec)) : 0] as const; }));
  const lines: Line[] = [];
  for (const t of new Set([...moved, ...worth.keys()])) {
    const token = cat.token(t), w = worth.get(t);
    if (!token || !w || isEth(t) || !moved.has(t) || isBait(token.symbol) || isBait(token.name)) continue;
    const d = said?.get(t) ?? null, pool = w.pool;
    // (a token of today: against its first trade, and not at yesterday's price of ETH, when there was no such token yet)
    const before = !pool ? null : opened.has(pool) ? firstPrice(d, w.usd) ?? priceBy(t, worth, (p) => (p === pool ? was.get(p) : now.get(p)), dec) : priceBy(t, worth, day, dec);
    lines.push({ token, before, dex: d, born: timeOfBlock(token.born) });
  }
  const rows = lines.map((l) => ({ l, volume: l.dex?.volume ?? null, born: l.born, depth: worth.get(l.token.address)!.depth, cap: l.token.supply === null ? null : l.token.supply * worth.get(l.token.address)!.usd }));
  const chosen = new Set([...sortMarket(rows, "volume").slice(0, LIST - NEW), ...sortMarket(rows, "new").slice(0, NEW), ...sortMarket(rows, "top").slice(0, 60)].map((r) => r.l)), keep = lines.filter((l) => chosen.has(l));
  const hot = new Set<PoolRow>(), follow = (t: string, left = 6) => { const p = worth.get(t === ETH ? WETH : t)?.pool; if (p && left > 0 && !hot.has(p)) { hot.add(p); follow(otherOf(p, t === ETH ? WETH : t), left - 1); } };
  follow(WETH);
  for (const l of keep) follow(l.token.address);
  return (board = { at: Date.now(), cat, worth, lines: keep, hot: [...hot], deep, volumes: !!said });
});
/** What DexScreener says about where tokens trade, against the pools that can be read here. */
function toldBy(said: ReadonlyMap<string, Dex> | null, pools: readonly PoolRow[], at: (p: PoolRow) => State | undefined): { main: Map<string, string>; told: Map<string, Worth> } {
  const main = new Map<string, string>(), told = new Map<string, Worth>();
  if (!said) return { main, told };
  const byId = new Map(pools.map((p) => [idOf(p), p])), hub = new Set(pools.flatMap((p) => { const s = at(p); return s && inHub(p, s) ? [p.a, p.b] : []; }));
  for (const [t, d] of said) {
    if (hub.has(t)) continue;
    const p = byId.get(d.pool), s = p && at(p);
    if (s && (!("root" in s) || s.liquidity > 0)) main.set(t, d.pool);
    else if (d.price && !isEth(t)) told.set(t, { usd: d.price, depth: Math.max(0, d.liquidity ?? 0) / 2, pool: null });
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
const makeList = oneOf(async () => {
  if (!board) await makeBoard();
  else if (Date.now() - board.at > BOARD_MS) makeBoard().catch((e) => console.warn("[ink] list unread:", (e as Error)?.message)); // (the old one stands meanwhile)
  const b = board!, dec = decimalsBy(b.cat), now = await statesOf(b.hot), at = (p: PoolRow) => now.get(p);
  const rows = b.lines.map((l): MarketRow => {
    const t = l.token.address, price = priceBy(t, b.worth, at, dec), w = b.worth.get(t)!;
    return { address: t, ...plain(l.token), price, change: price !== null && l.before ? (price / l.before - 1) * 100 : l.dex?.change ?? null, volume: l.dex?.volume ?? null, cap: price !== null && l.token.supply !== null ? price * l.token.supply : null, depth: l.dex?.liquidity ?? w.depth * 2, born: l.born, image: l.dex?.image ?? null, line: line.of.get(t) ?? "" };
  });
  const made: List = { at: Date.now(), of: b, eth: priceBy(WETH, b.worth, at, dec), rows };
  list = made;
  // the little price lines come after the list, never before it
  if (Date.now() - line.at > 600_000 || line.of.size === 0) { line.at = Date.now(); void drawLines(b).catch((e) => console.warn("[ink] price lines unread:", (e as Error)?.message)); }
  return made;
});
async function drawLines(b: Board): Promise<void> {
  const all = await hourly(b.hot, await headNow()), dec = decimalsBy(b.cat), of = new Map<string, string>();
  for (const l of b.lines) {
    const t = l.token.address;
    of.set(t, lineOf(all.map((h) => priceBy(t, b.worth, (p) => { const root = hours.get(p)?.get(h); return root ? { root, liquidity: 0 } : undefined; }, dec) ?? 0)));
  }
  line = { at: Date.now(), of };
}

/** The list, at most half a minute old while somebody looks at it. `part`: a figure is missing that should be there. */
export async function inkMarket(): Promise<{ at: number; eth: number | null; rows: MarketRow[]; part: boolean }> {
  const held = list;
  const l = !held ? await makeList() : Date.now() - held.at < PRICE_MS ? held : await Promise.race([makeList(), new Promise<List>((r) => setTimeout(() => r(held), 3_000))]).catch(() => held);
  return { at: l.at, eth: l.eth, rows: l.rows.map((r) => (r.line ? r : { ...r, line: line.of.get(r.address) ?? "" })), part: !l.of.volumes || line.of.size === 0 };
}

// ------------------------------------------------------------------------------------------------- one token, or a search

/** These tokens' pools as they stand now, and what the coins on their other side are worth. */
async function priced(cat: Catalogue, tokens: readonly TokenRow[], perToken: number): Promise<{ worth: Map<string, Worth>; state: Map<PoolRow, State>; pools: Map<string, PoolRow[]>; dec: (c: string) => number; said: (t: string) => Dex | null }> {
  const b = board ?? (await makeBoard()), dec = decimalsBy(cat), pools = new Map<string, PoolRow[]>();
  // (a famous token has hundreds of pools: the ones with money in them, and those opened since the board was made)
  const seen = (p: PoolRow) => b.deep.get(p) ?? ((p.born ?? 0) > b.cat.head ? 1e9 : 0);
  for (const t of tokens) pools.set(t.address, [...cat.poolsOf(t.address)].reverse().sort((x, y) => seen(y) - seen(x)).slice(0, perToken));
  const all = [...new Set([...pools.values()].flat())];
  const [state, said] = await Promise.all([statesOf([...new Set([...all, ...b.hot])]), figuresOf(tokens.map((t) => t.address))]), at = (p: PoolRow) => state.get(p);
  const coins = new Map<string, Worth>();
  for (const [c, w] of b.worth) { if (tokens.some((t) => t.address === c)) continue; const usd = w.pool && state.has(w.pool) ? priceBy(c, b.worth, at, dec) : w.usd; if (usd) coins.set(c, { ...w, usd }); }
  const { main, told } = toldBy(new Map(tokens.flatMap(({ address: t }) => { const d = said(t); return d ? [[t, d] as const] : []; })), all, at);
  for (const [t, w] of told) coins.set(t, w);
  return { worth: worthOf(all, at, dec, { known: coins, least: 1, main }), state, pools, dec, said };
}

/** What is typed into the search, over every token there is. */
export async function inkSearch(q: string): Promise<MarketRow[]> {
  const cat = await catalogue(), text = q.trim();
  let found = searchTokens(cat.all(), text, (t) => (board ? board.worth.get(t.address)?.depth ?? 0 : cat.rank(t.address)), 24);
  if (/^0x[0-9a-fA-F]{40}$/.test(text)) { const t = cat.token(text.toLowerCase()) ?? (await stranger(text)); found = t ? [t] : []; }
  else found = found.filter((t) => !isBait(t.symbol) && !isBait(t.name));
  if (!found.length) return [];
  const listed = new Map(((await inkMarket().catch(() => null))?.rows ?? []).map((r) => [r.address, r])), rest = found.filter((t) => !listed.has(t.address));
  const x = rest.length ? await priced(cat, rest, 12).catch(() => null) : null;
  return found.map((t) => listed.get(t.address) ?? rowOf(t, x?.worth.get(t.address), x?.said(t.address)));
}
/** (A price that nobody trades at, set in a pool of a few dollars, makes a token of billions out of nothing: not shown.) */
function rowOf(t: TokenRow, w: Worth | undefined, d: Dex | null | undefined): MarketRow {
  const cap = w && t.supply !== null ? w.usd * t.supply : null, price = w && (cap === null || (d?.volume ?? 0) > 0 || cap <= 10_000 * w.depth) ? w.usd : null;
  return { address: t.address, ...plain(t), price, change: d?.change ?? null, volume: d?.volume ?? null, cap: price === null ? null : cap, depth: d?.liquidity ?? (w && Number.isFinite(w.depth) ? w.depth * 2 : null), born: t.born > 0 ? timeOfBlock(t.born) : null, image: d?.image ?? null, line: "" };
}
/** A token that no pool was ever opened for. */
const stranger = async (address: string): Promise<TokenRow | null> => (await namesOf([{ address: getAddress(address.toLowerCase()).toLowerCase(), born: 0 }]))[0] ?? null;

/** The exchange a pool belongs to, by its name. */
const placeOf = (p: PoolRow): string => (p.kind === "v4" ? "Uniswap v4" : p.kind === "v3" ? (p.maker === V3_FACTORY ? "Uniswap v3" : "a v3 exchange") : V2_ROUTERS.find((r) => r.factory.toLowerCase() === p.maker)?.name ?? "a v2 exchange");
/** All a token's page needs to begin with. null = there is no such token. */
export async function inkTokenMarket(address: string): Promise<TokenMarket | null> {
  const cat = await catalogue(), a = address.toLowerCase(), t = isEth(a) ? null : cat.token(a) ?? (await stranger(a));
  if (!t) return null;
  const asked = Math.floor(Date.now() / 1000), { worth, state, pools, dec, said } = await priced(cat, [t], 60), own = pools.get(a) ?? [], at = (p: PoolRow) => state.get(p), eth = worth.get(WETH)?.usd ?? null;
  const listed = list?.rows.find((r) => r.address === a), w = worth.get(a);
  const row: MarketRow = { ...rowOf(t, w, said(a)), ...(listed ? { change: listed.change, volume: listed.volume, image: listed.image, line: listed.line, depth: listed.depth } : {}) };
  const markets = own.flatMap((p) => {
    const c = otherOf(p, a), s = at(p), usd = worth.get(c)?.usd ?? 0;
    if (!s || !eth || !usd || (p.kind !== "v4" && p.kind !== "v3" && p.kind !== "v2")) return [];
    const price = rateOf(p, s, a, dec) * usd, depth = price > 0 ? deepOf(p, s, c, worth, dec) : 0;
    if (w && !(price > w.usd * 0.6 && price < w.usd * 1.6)) return []; // (somebody's own idea of its price: no trade of the token's)
    if (depth < 25 && idOf(p) !== said(a)?.pool) return []; // (the pool of a launch site that keeps the money itself stands empty, and is traded)
    const m: Market = { kind: p.kind as "v4" | "v3" | "v2", at: p.kind === "v4" ? p.maker : p.at!, ...(p.kind === "v4" ? { id: idOf(p), ...(BigInt(p.hooks) ? { hook: p.hooks } : {}) } : {}), first: p.a === a, token: t.decimals, coin: dec(c), base: c, ...(isEth(c) ? {} : { rate: usd / eth }) };
    return [{ ...m, depth, symbol: isEth(c) ? "ETH" : plainName(cat.token(c)?.symbol ?? "?", 16), pool: idOf(p), fee: p.fee, place: placeOf(p) }];
  });
  // the pool its price is told by comes first, then the deepest
  const told = said(a)?.pool, main = markets.some((m) => m.pool === told) ? told : w?.pool ? idOf(w.pool) : "";
  markets.sort((x, y) => Number(y.pool === main) - Number(x.pool === main) || y.depth - x.depth).splice(12);
  const by = board, twin = by ? twinOf(t, cat.all(), (x) => (x.address === a ? w?.depth ?? 0 : by.worth.get(x.address)?.depth ?? 0)) : null;
  return { at: asked - 1, row, decimals: t.decimals, supply: t.supply, eth, ways: waysTo(a, own.filter((p) => !!usable(p)), at, worth, dec).map((x) => x.way), markets, twin: twin && { address: twin.address, ...plain(twin), depth: by!.worth.get(twin.address)!.depth * 2 } };
}
