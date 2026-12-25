import "server-only";
// Every token and every pool there is on Ink. The first 64 million blocks were read once and travel with the site
// (allTokens.data.ts); what was opened since is read from the chain's own logs, and each finished stretch of them is kept
// for good (keep.ts), so that a server that has just woken up asks for the last few hours only.
import { inflateRawSync } from "node:zlib";
import { parseAbi, type Address } from "viem";
import { INKPAD } from "../site";
import { standsOf, staysAwake, type PoolKind, type PoolRow, type State, type TokenRow } from "../market";
import { ETH, WETH } from "../swap/route";
import { KBTC, USDC, USDG, USDT0 } from "../swap/ways";
import { within } from "../../within";
import { behind } from "../../server/behind";
import { clientsFor } from "../../server/client";
import { mapLimited, MULTICALL3 } from "../../server/cache";
import { v4VenueOf } from "../../server/padV4Venue";
import { ALL_TOKENS } from "./allTokens.data";
import { keepFor } from "./keep";
import { node, olderAt, rootsAt, standAt } from "./poolState";

export interface Catalogue {
  /** the last block it knows */ head: number;
  token(address: string): TokenRow | undefined; poolsOf(address: string): readonly PoolRow[]; /** pools that something stands in */ living: readonly PoolRow[];
  all(): Iterable<TokenRow>; /** dollars behind a token when the list was made: only to order a search */ rank(address: string): number;
  /** false = something that was opened since the site was built did not read: there is more than this */ whole: boolean;
  /** everything that was opened up to `head` is in it, but for what `asleep` names (`whole` waits for the pools to be counted, too) */ all1: boolean;
  /** So many finished stretches, the oldest, are left out: of those it knows what the last count took along, that is all pools of a token that has one
   *  which is awake. */ left: number; /** in which of them this token has pools that it does not know (`withOlder` fetches them) */ asleep(address: string): readonly number[];
}
/** What travels with the site: also its v4 pools in one row, the empty ones too, those of the older kinds that next to nothing stood in, and the
 *  pool managers they were opened at. */
interface Home extends Catalogue { four: readonly PoolRow[]; idle: readonly PoolRow[]; managers: ReadonlySet<string> }
/** A pool by what it is. (Its number says the same, and is a slow hash.) */
export const poolName = (p: PoolRow): string => `${p.kind}${p.maker}${p.at ?? `${p.a}${p.b}${p.fee}.${p.spacing}.${p.hooks}`}`;
/** Those of `l` that are not in `there`. */
const besides = (l: readonly PoolRow[], there: readonly PoolRow[]): readonly PoolRow[] => { if (!l.length || !there.length) return l; const has = new Set(there.map(poolName)); return l.filter((p) => !has.has(poolName(p))); };
const file = (pools: Map<string, PoolRow[]>, p: PoolRow): void => { for (const c of [p.a, p.b]) { const l = pools.get(c); if (l) l.push(p); else pools.set(c, [p]); } };

let home: Home | null = null;
/** The part that travels with the site. */
export function atHome(): Home {
  if (home) return home;
  const all = inflateRawSync(Buffer.from(ALL_TOKENS, "base64")), first = 4 + all.readUInt32LE(0);
  const top = JSON.parse(all.toString("utf8", 4, first)) as { head: number; m: number; kinds: [PoolKind, string][]; types: [number, number, string][]; sizes: number[] };
  let at = first;
  const [addr, supply, dec, dep, age, names, kind, type, a, b, own] = top.sizes.map((n) => all.subarray(at, (at += n)));
  const tokens = new Map<string, TokenRow>(), rank = new Map<string, number>(), ids: string[] = [];
  names.toString("utf8").split("\u001e").forEach((line, i) => {
    const address = `0x${addr.toString("hex", 20 * i, 20 * i + 20)}`, [symbol, name] = line.split("\u001f"), units = supply.readDoubleLE(8 * i);
    ids.push(address);
    tokens.set(address, { address, symbol, name: name || symbol, decimals: dec[i], supply: units > 0 ? units : null, born: age.readUInt16LE(2 * i) * 1024 });
    if (dep[i]) rank.set(address, 2 ** (dep[i] / 8));
  });
  const pools = new Map<string, PoolRow[]>(), living: PoolRow[] = [], four: PoolRow[] = [], idle: PoolRow[] = [], coin = (i: number) => (i === 65_535 ? ETH : ids[i]);
  for (let i = 0, owned = 0; i < top.m; i++) {
    const [k, maker] = top.kinds[kind[i] & 127], [fee, spacing, hooks] = top.types[type.readUInt16LE(2 * i)];
    const p: PoolRow = { kind: k, maker, a: coin(a.readUInt16LE(2 * i)), b: coin(b.readUInt16LE(2 * i)), fee, spacing, hooks, ...(k === "v4" ? {} : { at: `0x${own.toString("hex", 20 * owned, 20 * ++owned)}` }) };
    file(pools, p);
    if (kind[i] & 128) living.push(p); else if (k !== "v4") idle.push(p);
    if (k === "v4") four.push(p);
  }
  return (home = { head: top.head, token: (t) => tokens.get(t), poolsOf: (t) => pools.get(t) ?? [], living, all: () => tokens.values(), rank: (t) => rank.get(t) ?? 0, whole: false, all1: false, left: 0, asleep: () => NONE, four, idle, managers: new Set(four.map((p) => p.maker)) });
}

// ------------------------------------------------------------------------------------------------------ what came later

const OPENED: Record<string, PoolKind> = {
  "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438": "v4", // Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)
  "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118": "v3", // PoolCreated(address,address,uint24,int24,address)
  "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9": "v2", // PairCreated(address,address,address,uint256)
};
interface OpenLog { address: string; topics: string[]; data: string; blockNumber: string }
/** One of those logs as a pool; null when it says something else. */
export function poolIn(l: OpenLog): PoolRow | null {
  const kind = OPENED[l.topics[0]], coin = (i: number) => `0x${(l.topics[i] ?? "").slice(26)}`.toLowerCase(), w = (i: number) => l.data.slice(2 + 64 * i, 66 + 64 * i), int = (h: string) => Number(BigInt.asIntN(256, BigInt(`0x${h || "0"}`)));
  const ok = (p: PoolRow): PoolRow | null => ([p.a, p.b, p.at ?? p.hooks].every((x) => /^0x[0-9a-f]{40}$/.test(x)) ? p : null), base = { maker: l.address.toLowerCase(), born: Number(l.blockNumber) };
  if (kind === "v4") return ok({ kind, ...base, a: coin(2), b: coin(3), fee: Number(`0x${w(0)}`), spacing: int(w(1)), hooks: `0x${w(2).slice(24)}`, start: BigInt(`0x${w(3) || "0"}`).toString() });
  if (kind === "v3") return ok({ kind, ...base, a: coin(1), b: coin(2), fee: Number(l.topics[3]), spacing: int(w(0)), hooks: "", at: `0x${w(1).slice(24)}` });
  return kind ? ok({ kind, ...base, a: coin(1), b: coin(2), fee: 3000, spacing: 0, hooks: "", at: `0x${w(0).slice(24)}` }) : null;
}

const TOKEN = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"]);
const clean = (v: unknown, most: number) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, most);
/** Tokens by what they say of themselves. One that has no decimals is none and is left out. */
export async function namesOf(tokens: readonly { address: string; born: number }[]): Promise<TokenRow[]> {
  const named = await mapLimited(Array.from({ length: Math.ceil(tokens.length / 150) }, (_, i) => tokens.slice(i * 150, (i + 1) * 150)), 4, async (part): Promise<TokenRow[]> => {
    const said = await node().multicall({ multicallAddress: MULTICALL3, allowFailure: true, batchSize: 0, contracts: part.flatMap(({ address }) => (["symbol", "name", "decimals", "totalSupply"] as const).map((functionName) => ({ address: address as Address, abi: TOKEN, functionName }))) });
    // (a line that broke is no "this is not a token")
    const broke = said.find((r) => r.status === "failure" && /fetch|timed? ?out|HTTP request|rate limit/i.test(String((r.error as Error)?.message)));
    if (broke) throw broke.error;
    return part.flatMap((t, k): TokenRow[] => { const [s, n, d, u] = said.slice(4 * k, 4 * k + 4).map((r) => (r.status === "success" ? r.result : null)); return d === null ? [] : [{ ...t, symbol: clean(s, 40), name: clean(n, 60) || clean(s, 40), decimals: Number(d), supply: u === null ? null : Number(u) / 10 ** Number(d) }]; });
  });
  return named.flat();
}

/** Ten hours, a day, and how often the pools are counted. */
const SHORT = 36_000, DAY = 86_400, TURN = 21_600;
interface Stretch { pools: PoolRow[]; tokens: TokenRow[] }
/** Four times a day every pool is looked at again: most are given up within hours, but one that was empty or asleep yesterday
 *  can be what everybody trades tomorrow. Alive is what moved within the day before or was opened in it, and what sleeps with money in
 *  it (`staysAwake`; of those that came with the site, whatever holds something); of the older kinds, what holds money (`awake`). `n` finished
 *  stretches were counted. `on`: which pools of those from `from` on are alive; `more` and `idle`: which of those that came with the site, v4 and
 *  older, and were not marked as holding something. `keep`: what is needed of the stretches before `from`: their pools that are alive (the first
 *  `alive`), all other pools of the tokens that have a living one, and what these tokens say of themselves. `asleep`: for each stretch before `from`
 *  the tokens that have a pool in it and none that is alive, by four bytes each (`brief`): nothing is taken along of those, and this says where it is. */
interface Count { n: number; from: number; on: number[][]; more: number[]; idle: number[]; alive: number; keep: Stretch; asleep: string[] }
const NONE: readonly number[] = [];
/** An address in four bytes, out of all of it: a launchpad can choose how its addresses begin and end. (Two that share them are taken for one now and
 *  then: a stretch is looked through for nothing.) */
const brief = (t: string): number => { let h = 0x811c9dc5; for (let i = 2; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193); return h >>> 0; };
const written = (l: Iterable<number>): string => { const n = Uint32Array.from(l).sort(), b = Buffer.alloc(4 * n.length); n.forEach((x, i) => b.writeUInt32LE(x, 4 * i)); return b.toString("base64"); };
const readOut = (text: string): number[] => { const b = Buffer.from(text, "base64"); return Array.from({ length: b.length >> 2 }, (_, i) => b.readUInt32LE(4 * i)); };
/** The stretches in which a token sleeps, by what the last count says. */
let places: { c: Count; of: Map<number, number[]> } | null = null;
function placesOf(c: Count): (t: string) => readonly number[] {
  if (places?.c !== c) { const of = new Map<number, number[]>(); c.asleep.forEach((text, k) => { for (const n of readOut(text)) { const l = of.get(n); if (l) l.push(k); else of.set(n, [k]); } }); places = { c, of }; }
  const { of } = places;
  return (t) => (ENOUGH.has(t) ? NONE : of.get(brief(t)) ?? NONE); // (a coin that others are paid with never sleeps, whatever its four bytes say)
}
/** (Under a name of its own: it says other things than what an older version kept as "living".) */
const kept = keepFor("pools"), counts = keepFor("counts");
/** So many of the counted stretches a server that has just started still puts together itself; so many (25 days) are looked through at a count, what
 *  is older as far as the last count took it along; and so many sleeping pools of living tokens go along. */
const NEAR = 2, BACK = 60, SISTERS = 3_000;

async function opened(from: number, to: number): Promise<PoolRow[]> {
  const step = Number(clientsFor(INKPAD.chainKey).logStep), starts: number[] = [], hex = (n: number) => `0x${n.toString(16)}`;
  for (let b = from; b <= to; b += step) starts.push(b);
  const logs = await mapLimited(starts, 3, async (b) => (await node("logs").request({ method: "eth_getLogs", params: [{ topics: [Object.keys(OPENED)], fromBlock: hex(b), toBlock: hex(Math.min(to, b + step - 1)) }] } as never)) as unknown as OpenLog[]);
  return logs.flat().map(poolIn).filter((p): p is PoolRow => !!p);
}
async function read(from: number, to: number, known: (t: string) => boolean): Promise<Stretch> {
  const pools = await opened(from, to), born = new Map<string, number>();
  for (const p of pools) for (const t of [p.a, p.b]) if (t !== ETH && !known(t) && !born.has(t)) born.set(t, p.born!);
  return { pools, tokens: await namesOf([...born].map(([address, b]) => ({ address, born: b }))) };
}
const memory = new Map<string, Stretch>();
async function hold(key: string, make: () => Promise<Stretch>): Promise<Stretch> {
  const hit = memory.get(key);
  if (hit) return hit;
  const text = await kept.get(key), got = text ? (JSON.parse(text) as Stretch) : await make();
  memory.set(key, got);
  if (!text) await kept.put(key, JSON.stringify(got));
  return got;
}

const counted = new Map<number, Count>();
let counting: Promise<void> | null = null, recount = 0;
const nameOf = (turn: number) => `${atHome().head}:q${turn}`;
/** The last count there is: that of this turn, or one of the week before it. */
async function countOf(turn: number): Promise<{ of: number; c: Count } | null> {
  for (let of = turn; of >= Math.max(0, turn - 28); of--) {
    const text = counted.has(of) ? null : await counts.get(nameOf(of));
    try { if (text) counted.set(of, JSON.parse(text) as Count); } catch { /* (cut short in the store: as if there were none) */ }
    const c = counted.get(of);
    if (c) return { of, c };
  }
  return null;
}
/** What has to stand in a pool of the older kinds, in the smallest units of a coin that others are paid with: about a hundred dollars. */
const ENOUGH = new Map<string, number>(([[ETH, 5e16], [WETH, 5e16], [USDC, 1e8], [USDT0, 1e8], [USDG, 1e8], [KBTC, 1e5]] as const).map(([c, n]) => [c.toLowerCase(), n]));
/** The older kinds are asked about one by one, here and with every list: so many at once; no more than so many are looked at, the newest and those
 *  that came with the site; and so many of them taken in, the deepest first. A flood of made-up ones must not stop the list. */
const ASKED = 400, LOOKED = 10_000, TAKEN = 600;
/** Those of the older kinds that hold money. Where neither coin is one that others are paid with: those that moved within the day. */
async function awake(pools: readonly PoolRow[], at: number): Promise<PoolRow[]> {
  const read = async (l: readonly PoolRow[], block: number): Promise<(State | null)[]> => (await mapLimited(Array.from({ length: Math.ceil(l.length / ASKED) }, (_, i) => i * ASKED), 2, (i) => olderAt(l.slice(i, i + ASKED), block))).flat();
  const now = await read(pools, at), held: [PoolRow, number][] = [], other: [PoolRow, State][] = [];
  pools.forEach((p, i) => {
    const s = now[i], known = [p.a, p.b].filter((c) => ENOUGH.has(c));
    if (!s) return;
    if (!known.length) { if ("root" in s ? s.liquidity > 0 : s.a > 0 && s.b > 0) other.push([p, s]); return; }
    const much = Math.max(...known.map((c) => standsOf(p, s, c, () => 0) / ENOUGH.get(c)!));
    if (much >= 1) held.push([p, much]);
  });
  const was = await read(other.map(([p]) => p), at - DAY);
  other.forEach(([p, s], i) => { const w = was[i]; if (!w || ("root" in s && "root" in w ? s.root !== w.root : "a" in s && "a" in w && (s.a !== w.a || s.b !== w.b))) held.push([p, 1]); });
  return held.sort(([, a], [, b]) => b - a).slice(0, TAKEN).map(([p]) => p);
}
/** The hooks of the pools that this site's own launches trade in. */
const ourHooks = (): Promise<ReadonlySet<string>> => within(v4VenueOf(clientsFor(INKPAD.chainKey)), 10_000).then((v) => new Set([v, ...(v?.before ?? [])].flatMap((x) => (x ? [x.hook.toLowerCase()] : []))), () => new Set<string>());
/** Of the pools that sleep at most so many are read on, those opened later first: anybody can fill a thousand. */
const SLEEPING = 2_000;
async function count(turn: number, at: number, n: number, last: Count | undefined): Promise<void> {
  await new Promise((r) => setTimeout(r, 1_500)); // (whoever asked first has his answer by then)
  const old = atHome(), marked = new Set(old.living), lo = last ? Math.max(0, n - BACK) : 0, from = Math.max(lo, n - NEAR), room = { left: NEW_AT_ONCE };
  const read = await mapLimited(Array.from({ length: n - lo }, (_, i) => lo + i), 4, (k) => finished(k, room)), all1 = read.filter((s): s is Stretch => !!s);
  if (all1.length < read.length) throw new Error("not every stretch did read");
  // (somebody can open another pool for a token that slept in a stretch which is not looked through any more: then its older ones come along again)
  const told: (t: string) => readonly number[] = last && lo ? placesOf(last) : () => NONE, again = [...new Set(lo ? all1.flatMap((s) => s.pools.flatMap((p) => [p.a, p.b])) : [])].flatMap((t) => { const k = told(t).filter((x) => x < lo); return k.length ? [[t, k] as const] : []; });
  if ((await mapLimited([...new Set(again.flatMap(([, k]) => k))], 4, (k) => finished(k, room))).some((s) => !s)) throw new Error("not every stretch did read");
  const theirs = again.flatMap(([t, k]) => olderOf(t, k) ?? []), along = (last?.keep.pools ?? []).filter((p) => p.born! < old.head + 1 + lo * SHORT);
  const far = [...along, ...besides([...new Set(theirs.flatMap((x) => x.pools))], along)].sort((x, y) => x.born! - y.born!), passed = all1.slice(0, from - lo), early = [...far, ...passed.flatMap((s) => s.pools)], late = all1.slice(from - lo).map((s) => s.pools);
  const every = [...early, ...late.flat(), ...old.four, ...old.idle];
  const all = every.filter((p) => p.kind === "v4" && !marked.has(p) && old.managers.has(p.maker));
  const now = await standAt(all, at), before = await rootsAt(all, at - DAY), ours = await ourHooks(), moved = (i: number) => now[i].root !== before[i];
  const rest = all.filter((p, i) => !moved(i) && (p.start ? staysAwake(p, now[i], ENOUGH, ours) : now[i].liquidity > 0)).sort((x, y) => (x.born ?? 0) - (y.born ?? 0)).slice(-SLEEPING);
  const alive = new Set([...all.filter((_, i) => moved(i)), ...rest, ...(await awake(every.filter((p) => p.kind !== "v4").slice(-LOOKED), at))]);
  // (A page shows all pools of its token: where one is alive, those that sleep go along with it. Not all of ETH's, of course. And a token is as old
  // as its first pool, also one whose living pool was opened later.)
  const up = new Set([...marked, ...alive].flatMap((p) => [p.a, p.b]).filter((c) => !ENOUGH.has(c))), first = early.filter((p) => alive.has(p));
  const pools = [...first, ...early.filter((p) => !alive.has(p) && (up.has(p.a) || up.has(p.b))).slice(-SISTERS)], coins = new Set([...up, ...pools.flatMap((p) => [p.a, p.b])]), tokens = new Map<string, TokenRow>();
  for (const t of [...theirs.flatMap((x) => x.token ?? []), ...(last?.keep.tokens ?? []), ...passed.flatMap((s) => s.tokens)]) if (coins.has(t.address) && !tokens.has(t.address)) tokens.set(t.address, t);
  // (where the stretches are not looked through any more, what the last count said of them holds)
  const sleep = Array.from({ length: from }, (_, k) => new Set(k < lo && last ? readOut(last.asleep[k] ?? "") : []));
  for (const p of early) for (const t of [p.a, p.b]) if (!ENOUGH.has(t) && !up.has(t)) sleep[Math.floor((p.born! - old.head - 1) / SHORT)].add(brief(t));
  const on = (l: readonly PoolRow[]) => l.flatMap((p, i) => (alive.has(p) ? [i] : [])), c: Count = { n, from, on: late.map(on), more: on(old.four), idle: on(old.idle), alive: first.length, keep: { pools, tokens: [...tokens.values()] }, asleep: sleep.map(written) };
  counted.set(turn, c);
  if (later) later.at = 0; // (whoever asks next gets them)
  await counts.put(nameOf(turn), JSON.stringify(c));
}

let tip: { k: number; to: number; s: Stretch } | null = null, tipKept = "";
/** The unfinished stretch as far as another server had read it, kept once for every hour of it: one that has just started asks for the logs
 *  and the names of the last hour only, and not of up to ten. */
const tips = keepFor("tip"), HOUR = 3_600, tipName = (k: number, hour: number) => `${atHome().head}:${k}:${hour}`;
async function tipBefore(k: number, from: number, head: number): Promise<typeof tip> {
  for (let hour = Math.floor((head - from) / HOUR); hour > 0; hour--) {
    const text = await tips.get(tipName(k, hour)), t = text ? (JSON.parse(text) as NonNullable<typeof tip>) : null;
    if (t) return t.k === k && t.to <= head ? t : null;
  }
  return null;
}
function keepTip(t: NonNullable<typeof tip>, from: number): void {
  const hour = Math.floor((t.to - from) / HOUR), name = tipName(t.k, hour);
  if (hour < 1 || tipKept === name) return;
  tipKept = name;
  behind(tips.put(name, JSON.stringify(t)));
}
/** All finished stretches put together: made again only when there is one more of them or they were counted again. */
let base: { key: string; tokens: Map<string, TokenRow>; pools: Map<string, PoolRow[]>; living: PoolRow[]; /** opened since the pools were counted */ news: PoolRow[] } | null = null;
let later: { at: number; now: Catalogue } | null = null, reading: Promise<Catalogue> | null = null, silent = 0;
/** Everything up to a minute ago. While it is read again the last one stands; when Ink does not answer, what the site brought
 *  with it (and nobody else waits for it then for a while). */
export function catalogue(maxAgeMs = 60_000): Promise<Catalogue> {
  if (later && Date.now() - later.at < maxAgeMs) return Promise.resolve(later.now);
  // (a look that does not end, lib/within.ts, is given up: what it had finished is kept)
  if (!reading) { reading = within(grow(), 60_000).then((now) => { later = { at: Date.now(), now }; silent = 0; return now; }).finally(() => { reading = null; }); behind(reading); }
  const stands = () => later?.now ?? atHome(), given = () => { silent = Date.now() + 20_000; return stands(); };
  // (what this server knew hours ago, before it slept, is waited for as if it knew nothing)
  return Date.now() < silent ? Promise.resolve(stands()) : Promise.race([reading, new Promise<null>((r) => setTimeout(() => r(null), later && Date.now() - later.at < 3_600_000 ? 1_500 : 6_000))]).then((c) => c ?? given(), given);
}
/** The look that is going on, waited for so long; null when it has not come to its end by then. When none is: the last one, unless it is over a
 *  minute old (then those after it have failed). */
export const lookedAt = async (ms: number): Promise<Catalogue | null> => (reading ? within(reading, ms).catch(() => null) : later && Date.now() - later.at < 60_000 ? later.now : null);
/** Whether more has been read by now than this one holds. */
export const knowsMore = (than: Catalogue): boolean => !!later && ((later.now.all1 && !than.all1) || (later.now.whole && !than.whole));
/** At most so many stretches are read for the first time in one go, the newest first: the next look finds them kept. */
const NEW_AT_ONCE = 6;
/** A finished stretch, as it was kept or as Ink's logs have it now. null: it did not read, or so many (`room`) are read from the logs already. */
const underWay = new Map<number, Promise<Stretch | null>>(), stretchName = (k: number) => `${atHome().head}:s:${k}`;
function finished(k: number, room: { left: number }): Promise<Stretch | null> {
  const old = atHome(), from = old.head + 1 + k * SHORT, now = underWay.get(k);
  if (now) return now;
  const work = hold(stretchName(k), async () => { if (--room.left < 0) throw new Error("later"); return read(from, from + SHORT - 1, (t) => !!old.token(t)); }).catch(() => null).finally(() => underWay.delete(k));
  underWay.set(k, work);
  return work;
}
/** The stretches that a catalogue leaves out, put together: once on a server that is asked for something in them. */
let past: { at: number; upTo: number; whole: boolean; tokens: Map<string, TokenRow>; pools: Map<string, PoolRow[]> } | null = null, digging: Promise<void> | null = null;
async function dig(upTo: number): Promise<void> {
  const room = { left: NEW_AT_ONCE }, parts = await mapLimited(Array.from({ length: upTo }, (_, k) => k), 8, (k) => finished(k, room)), tokens = new Map<string, TokenRow>(), pools = new Map<string, PoolRow[]>();
  for (const s of parts) { for (const t of s?.tokens ?? []) if (!tokens.has(t.address)) tokens.set(t.address, t); for (const p of s?.pools ?? []) file(pools, p); }
  past = { at: Date.now(), upTo, whole: parts.every((s) => !!s), tokens, pools };
}
/** The pools a token has in these stretches, and the token as the first of them names it. null: this server does not have all of them yet. */
function olderOf(t: string, at: readonly number[]): { pools: PoolRow[]; token: TokenRow | undefined } | null {
  const l = at.flatMap((k) => memory.get(stretchName(k)) ?? []);
  return l.length < at.length ? null : { pools: l.flatMap((s) => s.pools.filter((p) => p.a === t || p.b === t)), token: l.flatMap((s) => s.tokens.filter((x) => x.address === t))[0] };
}
/** The same catalogue with the pools of one token that it leaves out: they stand in a stretch or two. Throws when those do not read: then nobody can say
 *  where it is traded. */
export async function withOlder(cat: Catalogue, t: string): Promise<Catalogue> {
  const at = cat.asleep(t), room = { left: NEW_AT_ONCE };
  if (!at.length) return cat;
  await within(mapLimited([...at], 4, (k) => finished(k, room)), 5_000);
  const its = olderOf(t, at);
  if (!its) throw new Error("its older pools are not read yet");
  const here = cat.poolsOf(t), pools = [...besides(its.pools, here), ...here].sort((x, y) => (x.born ?? 0) - (y.born ?? 0));
  return { ...cat, asleep: (a) => (a === t ? NONE : cat.asleep(a)), token: (a) => (a === t && its.token) || cat.token(a), poolsOf: (a) => (a === t ? pools : cat.poolsOf(a)) };
}
/** The same catalogue with everything that slept when the pools were counted: for whoever looks for a token by its name. The lists do without. */
export async function withSleepers(cat: Catalogue): Promise<Catalogue> {
  if (!cat.left) return cat;
  if (!past || past.upTo < cat.left || (!past.whole && Date.now() - past.at > 20_000)) await (digging ??= dig(cat.left).finally(() => { digging = null; }));
  const p = past!, old = atHome(), all1 = cat.all1 && p.whole && p.upTo >= cat.left;
  return {
    ...cat, all1, left: all1 ? 0 : cat.left, asleep: (t) => (all1 ? NONE : cat.asleep(t)),
    token: (t) => { const x = cat.token(t), y = p.tokens.get(t); return x && y && y.born < x.born ? { ...x, born: y.born } : x ?? y; },
    // (one that is in both is told as the lists know it: what was read of it is kept under that very object)
    poolsOf: (t) => { const here = cat.poolsOf(t), more = p.pools.get(t); return !more ? here : [...here, ...besides(more, here)].sort((x, y) => (x.born ?? 0) - (y.born ?? 0)); },
    all: function* () { for (const t of cat.all()) { if (old.token(t.address) === t) break; yield t; } for (const t of p.tokens.values()) if (!cat.token(t.address)) yield t; yield* old.all(); },
  };
}
/** Pools of the older kinds are asked about one by one. A few come in a week; a flood of made-up ones must not stop the list. */
const OLDER = 300;
/** Before anything was counted at most so many of the pools that were opened since the site was built are read for the lists, the newest. */
const UNCOUNTED = 8_000;
async function grow(): Promise<Catalogue> {
  const old = atHome(), head = Number(await node("logs").getBlockNumber({ cacheTime: 0 })), since = old.head + 1;
  const known = (t: string) => !!old.token(t), full = Math.max(0, Math.floor((head - 60 - since) / SHORT)), of = (k: number) => since + k * SHORT;
  // the stretch that is still being written: only what came since the last look
  const newest = (async (): Promise<Stretch> => {
    if (tip?.k !== full || tip.to > head) { const kept = tip ? null : await within(tipBefore(full, of(full), head), 1_500).catch(() => null); tip = kept ?? { k: full, to: of(full) - 1, s: { pools: [], tokens: [] } }; }
    const t = tip;
    while (head > t.to) {
      // (its last minute is read once more: a node can name a block whose logs it does not hand out yet, and what is left out here would be
      // missing on every server that goes on from this)
      const was = t.to, from = Math.max(of(full), was - 59), there = new Set(t.s.pools.filter((p) => p.born! >= from).map(poolName));
      const seen = new Set(t.s.tokens.map((x) => x.address)), more = await read(from, head, (a) => known(a) || seen.has(a));
      // (a look that was given up can still end: what another one put in meanwhile does not come in twice)
      if (t.to === was) { t.s = { pools: [...t.s.pools, ...more.pools.filter((p) => !there.has(poolName(p)))], tokens: [...t.s.tokens, ...more.tokens] }; t.to = head; }
    }
    keepTip(t, of(full));
    return t.s;
  })();
  newest.catch(() => {});
  // (the last two are needed whatever the count says)
  const room = { left: NEW_AT_ONCE }, turn = Math.floor((head - 60 - since) / TURN), soon = Promise.all([full - 1, full - 2].filter((k) => k >= 0).map((k) => finished(k, room)));
  const got = await countOf(turn), last = got?.c, lo = last ? Math.min(last.from, full) : 0;
  await soon;
  const parts = (await mapLimited(Array.from({ length: full - lo }, (_, i) => full - 1 - i), 4, (k) => finished(k, room))).reverse(), all1 = parts.every((s) => !!s);
  if (got?.of !== turn && all1 && !counting && Date.now() > recount) {
    recount = Date.now() + 600_000;
    counting = within(count(turn, turn ? old.head + turn * TURN : head, Math.floor((turn * TURN) / SHORT), last), 120_000).catch((e) => console.warn("[ink] pools not counted:", (e as Error)?.message)).finally(() => { counting = null; });
    behind(counting);
  }
  const whole = all1 && (!!last || !counting), key = `${lo}:${parts.map((s) => (s ? 1 : 0)).join("")}:${got ? got.of : ""}`;
  if (base?.key !== key) {
    const tokens = new Map<string, TokenRow>(), pools = new Map<string, PoolRow[]>(), living = [...old.living, ...(last?.more ?? []).map((i) => old.four[i]), ...(last?.idle ?? []).map((i) => old.idle[i])], older: PoolRow[] = [], held: PoolRow[] = [], uncounted: PoolRow[] = [], news: PoolRow[] = [];
    // (what one count took along the next one takes along, too: the same pool stays the same object, and what was read of it stays known)
    const had = new Map<string, PoolRow>(last?.keep.pools.length ? [...(base?.pools.values() ?? [])].flat().map((p) => [poolName(p), p] as const) : []);
    for (const t of last?.keep.tokens ?? []) tokens.set(t.address, t);
    last?.keep.pools.forEach((x, i) => { const p = had.get(poolName(x)) ?? x; file(pools, p); if (i < last.alive) (p.kind === "v4" ? living : held).push(p); });
    parts.forEach((s, i) => {
      const k = lo + i, on = s && last && k >= last.from && k < last.n ? new Set(last.on[k - last.from]) : null;
      // (a token is as old as its first pool, whatever is opened for it later)
      for (const t of s?.tokens ?? []) if (!tokens.has(t.address)) tokens.set(t.address, t);
      if (s && !on) news.push(...s.pools);
      s?.pools.forEach((p, i) => { file(pools, p); if (p.kind !== "v4") (on?.has(i) ? held : older).push(p); else if (old.managers.has(p.maker) && (!on || on.has(i))) (on ? living : uncounted).push(p); });
    });
    base = { key, tokens, pools, news, living: [...living, ...uncounted.slice(-UNCOUNTED), ...held, ...older.slice(-OLDER)] };
  }
  const b = base, late = await newest, young = new Map(late.tokens.map((t) => [t.address, t])), fresher = new Map<string, PoolRow[]>();
  for (const p of late.pools) file(fresher, p);
  // Somebody has opened another pool for a token that slept when the pools were counted: by that one alone it would cost whatever he likes. So its older
  // ones are fetched, too, a stretch or two that this server keeps from then on. Until they are here the lists do without that token.
  const where: (t: string) => readonly number[] = last && lo ? placesOf(last) : () => NONE, woken = lo ? [...new Set([...b.news, ...late.pools].flatMap((p) => [p.a, p.b]))].filter((t) => where(t).length) : [];
  const lacks = [...new Set(woken.flatMap((t) => where(t)))].filter((k) => !memory.has(stretchName(k)));
  if (lacks.length) { const more = { left: NEW_AT_ONCE }, fetching = mapLimited(lacks, 8, (k) => finished(k, more)); behind(fetching); await within(fetching, 1_500).catch(() => {}); }
  // (some can be known all the same, for a count took them along: each is told once, as the lists know it)
  const back = new Map(woken.flatMap((t) => { const its = olderOf(t, where(t)); return its ? [[t, { ...its, pools: besides(its.pools, b.pools.get(t) ?? []) }] as const] : []; })), out = new Set(woken.filter((t) => !back.has(t))), first = (t: TokenRow): TokenRow => back.get(t.address)?.token ?? t;
  const newer = [...new Set([...back.values()].flatMap((x) => x.pools)), ...late.pools].filter((p) => (p.kind === "v4" ? old.managers.has(p.maker) : true) && !out.has(p.a) && !out.has(p.b)).slice(-4_000);
  const living = [...(out.size ? b.living.filter((p) => !out.has(p.a) && !out.has(p.b)) : b.living), ...newer.filter((p) => p.kind === "v4"), ...newer.filter((p) => p.kind !== "v4").slice(-OLDER)], poolsOf = (t: string): readonly PoolRow[] => { const l = b.pools.get(t), m = fresher.get(t); return l || m ? [...old.poolsOf(t), ...(back.get(t)?.pools ?? []), ...(l ?? []), ...(m ?? [])] : old.poolsOf(t); };
  return {
    head, whole, all1, left: lo, asleep: (t) => (back.has(t) ? NONE : where(t)), rank: old.rank, living, poolsOf,
    token: (t) => old.token(t) ?? back.get(t)?.token ?? b.tokens.get(t) ?? young.get(t), all: function* () { for (const t of young.values()) if (!b.tokens.has(t.address)) yield first(t); for (const t of b.tokens.values()) yield first(t); yield* old.all(); },
  };
}
