import "server-only";
// The pad's launches as the token list and a token's own page show them, read with as few questions as possible: what never
// changes about a token is asked once, the rest of a hundred tokens goes into one call, and the pad's own list is looked
// through from its last known launch on. One round of calls while nothing was launched, two more when something was.
// (Before: a call for every token's pool on each refresh, the whole list from its start, and only its oldest 5,000.)
import { encodeAbiParameters, getAddress, keccak256, parseAbi, type Address, type Hex } from "viem";
import { launchpadAbi } from "../../generated/launchpad.abi";
import { curveOfAbi, needsCurveOf, resolveCurveOf, DEFAULT_CURVE, type CurveParams } from "../../curveCustom";
import { mapLimited, MULTICALL3 } from "../../server/cache";
import { chainSaidNo } from "../../server/chainAnswer";
import type { ChainClients } from "../../server/client";
import { poolIdOf, sqrtFromSlot0Word, v4VenueOf, type V4Key, type V4Venue } from "../../server/padV4Venue";

/** What the pad says of a launch, as lib/server/read.ts reads it too. */
export interface InkState {
  mode: number; graduated: boolean; gradV2?: boolean; pool: Address; quote: Address; virtualBase: bigint; virtualToken: bigint; realBase: bigint;
  category: number; lpMode: number; baseTaxBps: number; launchTaxBps: number; launchTaxDuration: number; unlockTime: bigint; vault: Address;
}
/** What is fixed for a token's life. */
export interface InkFacts { token: Address; pad: Address; name: string; symbol: string; uri: string; creator: Address; /** unix seconds */ bornAt: number; curve: CurveParams; /** where the pool manager keeps its pool's price, and the venue that opened the pool */ pool: { isT0: boolean; slot: Hex; venue: Address } | null }
/** The pool's whole liquidity: put in once by the venue, and taken out by nobody before `until`. */
export interface InkLocked { lower: number; upper: number; liquidity: bigint; until: number; released: boolean }
export interface InkNow { facts: InkFacts; st: InkState; snipe: readonly [number, number, number, bigint, bigint] | null; /** what its creator holds */ devBal: bigint; /** null while it is priced off its curve */ sqrtPriceX96: bigint | null; isT0: boolean }
export interface InkListed { token: Address; pad: Address }

const TOKEN = parseAbi([
  "function name() view returns (string)", "function symbol() view returns (string)", "function metadataURI() view returns (string)",
  "function creator() view returns (address)", "function launchTime() view returns (uint64)", "function balanceOf(address) view returns (uint256)",
  "function antiSnipe() view returns (uint16, uint16, uint16, uint256, uint256)",
]);
const PAD = parseAbi(["function router() view returns (address)"]);
const VENUE = parseAbi(["function hook() view returns (address)", "function poolManager() view returns (address)", "function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))", "function positionOf(address token) view returns (int24 tickLower, int24 tickUpper, uint128 liquidity, uint64 unlockTime, bool released)"]);
const POOLS = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
/** The newest of them, should there ever be more. */
const MOST = 5_000;
const low = (a: string) => a.toLowerCase();
const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
const chunks = <T>(l: readonly T[], n: number): T[][] => range(0, Math.ceil(l.length / n)).map((i) => l.slice(i * n, i * n + n));

type Question = { address: Address; abi: unknown; functionName: string; args?: readonly unknown[] };
/** These questions in one call. One the chain refused reads undefined; rejects when the call itself did not come back. */
async function ask(c: ChainClients, contracts: Question[]): Promise<unknown[]> {
  if (!contracts.length) return [];
  const r = (await c.publicClient.multicall({ contracts: contracts as never, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 0 })) as { status: string; result?: unknown; error?: unknown }[];
  const lost = r.find((x) => x.status !== "success" && !chainSaidNo(x.error));
  if (lost && !r.some((x) => x.status === "success")) throw lost.error;
  return r.map((x) => (x.status === "success" ? x.result : undefined));
}

// ── the pad's own list ──
const PAGE = 256, AHEAD = 24, PAGES = 64;
const lists = new Map<string, Address[]>(); // pad -> its launches, oldest first
const listKey = (c: ChainClients, pad: string) => `${c.cfg.key}:${low(pad)}`;
const padsOf = (c: ChainClients): Address[] => [...c.addr.legacyLaunchpads].reverse().concat(c.addr.launchpad);
async function launchesOf(c: ChainClients, pad: Address): Promise<void> {
  const key = listKey(c, pad), had = lists.get(key) ?? [];
  // (a pad's list only ever grows; past its end it refuses, and that is how its end is known)
  const get = async (at: number[]) => (await ask(c, at.map((i) => ({ address: pad, abi: launchpadAbi, functionName: "allTokens", args: [BigInt(i)] })))) as (Address | undefined)[];
  const upToEnd = (l: (Address | undefined)[]) => { const n = l.findIndex((a) => !a); return (n < 0 ? l : l.slice(0, n)).map((a) => getAddress(a!)); };
  if (had.length) {
    const [last, ...next] = await get(range(had.length - 1, had.length + AHEAD));
    // (another chain under the same address, as a test's: from the start)
    if (!last || getAddress(last) !== had[had.length - 1]) { lists.delete(key); return launchesOf(c, pad); }
    const fresh = upToEnd(next);
    if (fresh.length) lists.set(key, had.concat(fresh));
    if (fresh.length === AHEAD) await launchesOf(c, pad);
    return;
  }
  // nothing known yet: the first page, and with it the first entry of each page after it, which says how many there are
  const got = await get([...range(0, PAGE), ...range(1, PAGES).map((k) => k * PAGE)]), first = upToEnd(got.slice(0, PAGE));
  const pages = first.length < PAGE ? 0 : upToEnd(got.slice(PAGE)).length;
  const all = first.concat(...(await mapLimited(range(1, pages + 1), 8, async (k) => upToEnd(await get(range(k * PAGE, (k + 1) * PAGE))))));
  lists.set(key, all);
  if (pages === PAGES - 1) await launchesOf(c, pad); // (longer than that: on from there)
}

// ── the tokens ──
const facts = new Map<string, InkFacts>();
const locks = new Map<string, InkLocked>();
let venue: V4Venue | null = null;

/** What lies in the token's pool, null while it was not read. (Read with the token itself.) */
export const inkLocked = (token: string): InkLocked | null => locks.get(low(token)) ?? null;

/** Tokens nobody has read here yet take nine questions each and a second round, the others four. */
async function readSome(c: ChainClients, list: { token: Address; pad?: Address }[], out: Map<string, InkNow>, none: Set<string>): Promise<void> {
  // (with pads that were replaced each pool belongs to its own pad's venue, so those are found out first)
  if (!venue && c.addr.legacyLaunchpads.length) venue = await v4VenueOf(c);
  const q: Question[] = [], push = (address: Address, abi: unknown, functionName: string, args?: readonly unknown[]) => q.push({ address, abi, functionName, ...(args ? { args } : {}) }) - 1;
  const customPad = needsCurveOf(c.cfg, c.addr.launchpad, { mode: 1, graduated: false });
  const pads = [c.addr.launchpad, ...c.addr.legacyLaunchpads];
  // (a server that just woke up asks the venue it is configured with, and in the same breath whether it is the pad's)
  const doors = venue ? [venue, ...(venue.before ?? [])].map((v) => v.venue) : [c.addr.router];
  const check = venue ? [] : [push(c.addr.launchpad, PAD, "router"), push(c.addr.router, VENUE, "hook"), push(c.addr.router, VENUE, "poolManager")];
  const plans = list.map(({ token, pad }) => {
    const f = facts.get(low(token)), at = f ? [f.pad] : pad ? [pad] : pads;
    return {
      token, f, at, launch: at.map((p) => push(p, launchpadAbi, "getLaunch", [token])), snipe: push(token, TOKEN, "antiSnipe"),
      bal: f ? push(token, TOKEN, "balanceOf", [f.creator]) : -1, word: f?.pool && venue ? push(venue.pm, POOLS, "extsload", [f.pool.slot]) : -1,
      ...(f ? {} : {
        name: push(token, TOKEN, "name"), symbol: push(token, TOKEN, "symbol"), uri: push(token, TOKEN, "metadataURI"), creator: push(token, TOKEN, "creator"), born: push(token, TOKEN, "launchTime"),
        curve: customPad ? at.map((p) => push(p, curveOfAbi, "curveOf", [token])) : [], keys: doors.map((v) => push(v, VENUE, "keyOf", [token])),
      }),
    };
  });
  const a = await ask(c, q);
  const [router, hook, pm] = check.map((i) => a[i] as Address | undefined);
  if (router && hook && pm && low(router) === low(c.addr.router)) venue = { venue: getAddress(router), hook: getAddress(hook), pm: getAddress(pm) };
  const v = venue ?? (venue = await v4VenueOf(c).catch(() => null));
  const more: Question[] = [], later: { now: InkNow; bal: number; word: number; lock: number }[] = [], today = Date.now() / 1000;
  for (const p of plans) {
    const mine = p.launch.findIndex((i) => { const st = a[i] as InkState | undefined; return !!st?.pool && !/^0x0+$/.test(st.pool); });
    if (mine < 0) { if (p.launch.every((i) => a[i] !== undefined)) none.add(low(p.token)); continue; } // every pad answered, and none launched it
    const st = a[p.launch[mine]] as InkState;
    let f = p.f;
    if (!f) {
      const [name, symbol, uri, creator, born] = [p.name, p.symbol, p.uri, p.creator, p.born].map((i) => a[i!]) as [string?, string?, string?, Address?, bigint?];
      if (name === undefined || symbol === undefined || uri === undefined || !creator) continue;
      const at = p.keys!.findIndex((i) => !!a[i]), key = at < 0 ? null : (a[p.keys![at]] as V4Key);
      f = {
        token: p.token, pad: p.at[mine], name, symbol, uri, creator, bornAt: Number(born ?? 0n), curve: p.curve!.length ? resolveCurveOf(a[p.curve![mine]]) : DEFAULT_CURVE,
        pool: key ? { isT0: low(key.currency0) === low(p.token), slot: keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolIdOf(key), 6n])), venue: doors[at] } : null,
      };
      // (a launch whose curve did not read is not remembered: its progress would be counted against the wrong goal for good)
      if (!customPad || st.mode === 0 || a[p.curve![mine]] !== undefined) facts.set(low(p.token), f);
    }
    const now: InkNow = { facts: f, st, snipe: (a[p.snipe] as InkNow["snipe"]) ?? null, devBal: a[p.bal] as bigint, sqrtPriceX96: null, isT0: !!f.pool?.isT0 };
    const pooled = st.mode === 0 || st.graduated, word = a[p.word] as Hex | undefined, held = locks.get(low(p.token));
    if (pooled && word) now.sqrtPriceX96 = sqrtFromSlot0Word(word);
    const wait = { now, bal: now.devBal === undefined ? more.push({ address: p.token, abi: TOKEN, functionName: "balanceOf", args: [f.creator] }) - 1 : -1, word: pooled && !word && f.pool && v ? more.push({ address: v.pm, abi: POOLS, functionName: "extsload", args: [f.pool.slot] }) - 1 : -1,
      lock: pooled && f.pool && !(held && (held.released || held.until > today)) ? more.push({ address: f.pool.venue, abi: VENUE, functionName: "positionOf", args: [p.token] }) - 1 : -1 };
    later.push(wait);
  }
  const b = await ask(c, more).catch(() => []); // (those that needed nothing more are read all the same)
  for (const { now, bal, word, lock } of later) {
    if (bal >= 0) now.devBal = b[bal] as bigint;
    if (typeof now.devBal !== "bigint") continue; // what the creator holds is a warning people act on: never guessed
    if (word >= 0 && b[word]) now.sqrtPriceX96 = sqrtFromSlot0Word(b[word] as Hex);
    const l = b[lock] as readonly [number, number, bigint, bigint, boolean] | undefined;
    if (l && l[2] > 0n) locks.set(low(now.facts.token), { lower: l[0], upper: l[1], liquidity: l[2], until: Number(l[3]), released: l[4] });
    if ((now.st.mode === 0 || now.st.graduated) && !now.sqrtPriceX96) continue;
    out.set(low(now.facts.token), now);
  }
}

/** These tokens as they are now. `none`: the pad answered, and it never launched it. In neither: not read. */
export async function inkLaunchesNow(c: ChainClients, list: readonly { token: Address; pad?: Address }[]): Promise<{ now: Map<string, InkNow>; none: Set<string> }> {
  const now = new Map<string, InkNow>(), none = new Set<string>();
  const met = list.filter((x) => facts.has(low(x.token))), fresh = list.filter((x) => !facts.has(low(x.token)));
  // (names and pictures come with the new ones: fewer of them fit into one answer)
  await mapLimited([...chunks(met, 100), ...chunks(fresh, 40)], 8, (some) => readSome(c, some, now, none).catch(() => {}));
  return { now, none };
}

/** Every launch known to this server, oldest first: what a replaced pad launched comes before the current one's. */
export function inkListed(c: ChainClients): InkListed[] {
  const seen = new Set<string>();
  return padsOf(c).flatMap((pad) => (lists.get(listKey(c, pad)) ?? []).map((token) => ({ token, pad }))).filter((x) => !seen.has(low(x.token)) && !!seen.add(low(x.token)));
}

/** The launches, oldest first, and how they stand now. Rejects when a pad's list did not read and is not known from before. */
export async function inkLaunches(c: ChainClients): Promise<{ all: InkListed[]; now: Map<string, InkNow> }> {
  // the known ones are read while their pads are asked whether there are more
  const had = inkListed(c), known = new Set(had.map((x) => low(x.token)));
  const [, first] = await Promise.all([
    Promise.all(padsOf(c).map((p) => launchesOf(c, p).catch((e) => { if (!lists.has(listKey(c, p))) throw e; }))),
    inkLaunchesNow(c, had.slice(-MOST)),
  ]);
  const all = inkListed(c).slice(-MOST), fresh = all.filter((x) => !known.has(low(x.token)));
  if (fresh.length) for (const [k, v] of (await inkLaunchesNow(c, fresh)).now) first.now.set(k, v);
  return { all, now: first.now };
}
