import "server-only";
import { EKUBO, ETH, STRK, USDC, USDC_E, USDT, WBTC } from "../../../starknet/constants";
import { indexOfTick } from "../../../starknet/dex/ekuboMath";
import { norm, same, type DexPool, type EkuboKey, type EkuboPool, type EkuboSnap, type Snap, type V2Pool, type V2Snap, type World } from "../../../starknet/dex/pools";
import { selector } from "../rpc";
import { ekuboPairPools } from "../ekuboPools";
import { budgets, dexPaused } from "./budget";
import { blockNumber, dexCalls, dexRpc, type DexCall } from "./reads";

/**
 * STARKPad DEX pool graph: every pool the engine quotes locally, with its live state.
 *
 * - Which pools: Ekubo's index for each pair (through the shared ekuboPairPools cache, under a tiny
 *   budget), JediSwap v1 and 10KSwap pairs from their factories. Pairs among the two traded tokens and
 *   the hub tokens, loaded lazily on first quote, direct pair first.
 * - Ekubo state ON CHAIN, all reads pinned to one block: price, liquidity, and the initialized ticks
 *   in a band around the price (Core's next/prev_initialized_tick + get_pool_tick_liquidity_delta).
 *   No Ekubo HTTP for ticks: Ekubo's API blocked this host's IP on 2026-12-13.
 * - Then kept current from Core's own events: Swapped carries the price, tick and liquidity after
 *   every swap; PositionUpdated carries every liquidity change. One getEvents call every few
 *   seconds covers every pool, and only while someone quoted in the last 10 minutes.
 * - V2 reserves: read at quote time when older than 10 s (one small batch).
 * Pools with an Ekubo extension (TWAMM, limit orders, fee hooks, launch extensions) can change a
 * swap's result, so they are never quoted locally: Ekubo's quoter and AVNU (the floors) cover them.
 */

export const HUBS = [STRK, ETH, USDC, USDC_E, USDT, WBTC].map((t) => norm(t.address));

const BAND_TICKS = Number(process.env.STARKPAD_DEX_BAND_TICKS) > 0 ? Number(process.env.STARKPAD_DEX_BAND_TICKS) : 300_000; // ±~35%
const WALK_ROUNDS = 40;
const POOLS_PER_PAIR = 3;
/** Pool loads at once (each is ~20-40 sequential rounds); the rest wait in priority order. */
const LOADS_AT_ONCE = 2;
/** A pool whose load failed is not tried again for this long. */
const LOAD_RETRY_MS = 60_000;
const PAIR_TTL_MS = 30 * 60_000;
const V2_TTL_MS = 10_000;
const FOLLOW_MS = 3_000;
/** Blocks of Swapped history read once to learn which Ekubo pools trade (≈1 call per 1,000 blocks). */
const BACKFILL_BLOCKS = Number(process.env.STARKPAD_DEX_BACKFILL_BLOCKS) > 0 ? Number(process.env.STARKPAD_DEX_BACKFILL_BLOCKS) : 20_000;
const IDLE_MS = 10 * 60_000;
const SWAPPED = BigInt(selector("Swapped"));
const POSITION_UPDATED = BigInt(selector("PositionUpdated"));

const JEDI_V1_FACTORY = "0x00dad44c139a476c7a17fc8141e6db680e9abc9f56fe249a105094c44382c2fd";
const TENK_FACTORY = "0x01c0a36e26a8f822e0d81f20a5a562b16a8f8a3dfd99801367dd2aea8f1a87a2";

type PoolMeta = { at: number; v2At?: number };
interface GraphState {
  pools: Map<string, DexPool>;
  world: World;
  meta: Map<string, PoolMeta>;
  pairs: Map<string, { at: number; ids: string[] }>;
  loading: Map<string, Promise<void>>;
  follow: { last: number; timer: ReturnType<typeof setTimeout> | null; running: boolean; errors: number };
  lastUse: number;
  /** Pools seen trading (from Core's Swapped events): pair -> pool id -> key and swap count. */
  seen: Map<string, Map<string, { key: EkuboKey; swaps: number }>>;
  backfill: Promise<void> | null;
  queue: { id: string; prio: number; done: () => void }[];
  active: number;
  failedAt: Map<string, number>;
  stats: { loads: number; loadFails: number; events: number; resets: number };
}
const G = globalThis as unknown as { __starkpadDexGraph?: GraphState };
const S: GraphState = (G.__starkpadDexGraph ??= {
  pools: new Map(), world: new Map(), meta: new Map(), pairs: new Map(), loading: new Map(),
  follow: { last: 0, timer: null, running: false, errors: 0 }, lastUse: 0, seen: new Map(), backfill: null, queue: [], active: 0, failedAt: new Map(),
  stats: { loads: 0, loadFails: 0, events: 0, resets: 0 },
});

const pairKey = (a: string, b: string) => (BigInt(a) < BigInt(b) ? `${norm(a)}-${norm(b)}` : `${norm(b)}-${norm(a)}`);
export const ekuboPoolId = (k: EkuboKey) => `ekubo:${norm(k.token0)}:${norm(k.token1)}:${k.fee.toString(16)}:${k.tickSpacing}:${norm(k.extension)}`;
const keyFelts = (k: EkuboKey): bigint[] => [BigInt(k.token0), BigInt(k.token1), k.fee, BigInt(k.tickSpacing), BigInt(k.extension)];
const i129 = (t: number): bigint[] => [BigInt(Math.abs(t)), t < 0 ? 1n : 0n];
const rdI = (m: string, s: string) => Number(BigInt(m)) * (BigInt(s) ? -1 : 1);

// --- block ---------------------------------------------------------------------------------------

let blockMemo: { at: number; n: number } | null = null;
async function latestBlock(opts: { background?: boolean } = {}): Promise<number> {
  if (blockMemo && Date.now() - blockMemo.at < 2_000) return blockMemo.n;
  const n = await blockNumber(opts);
  blockMemo = { at: Date.now(), n };
  return n;
}

// --- Ekubo pools ---------------------------------------------------------------------------------

/** Reads one Ekubo pool's state and ticks at one block. */
export async function loadEkuboPool(key: EkuboKey, band = BAND_TICKS): Promise<{ pool: EkuboPool; snap: EkuboSnap; block: number }> {
  const bg = { background: true };
  const block = await latestBlock(bg);
  const at = { block_number: block };
  const kf = keyFelts(key);
  const [price, liq] = await dexCalls([{ to: EKUBO.core, entry: "get_pool_price", calldata: kf }, { to: EKUBO.core, entry: "get_pool_liquidity", calldata: kf }], at, bg);
  if (!price || !liq) throw new Error("pool unreadable");
  const sqrt = BigInt(price[0]) + (BigInt(price[1]) << 128n);
  if (sqrt === 0n) throw new Error("pool not initialized");
  const tick = rdI(price[2], price[3]);
  const liquidity = BigInt(liq[0]);
  const found = new Set<number>();
  let up = tick, dn = tick, bandHi = tick, bandLo = tick;
  let upDone = false, dnDone = false;
  const deltas = new Map<number, bigint>();
  let askDeltas: number[] = [];
  for (let round = 0; round < WALK_ROUNDS && !(upDone && dnDone && !askDeltas.length); round++) {
    const calls: DexCall[] = [];
    const kinds: ("up" | "dn" | number)[] = [];
    if (!upDone) (calls.push({ to: EKUBO.core, entry: "next_initialized_tick", calldata: [...kf, ...i129(up), 2n] }), kinds.push("up"));
    if (!dnDone) (calls.push({ to: EKUBO.core, entry: "prev_initialized_tick", calldata: [...kf, ...i129(dn), 2n] }), kinds.push("dn"));
    for (const t of askDeltas) (calls.push({ to: EKUBO.core, entry: "get_pool_tick_liquidity_delta", calldata: [...kf, ...i129(t)] }), kinds.push(t));
    askDeltas = [];
    const res = await dexCalls(calls, at, bg);
    res.forEach((r, i) => {
      const k = kinds[i];
      if (!r) throw new Error("tick read failed");
      if (typeof k === "number") {
        deltas.set(k, BigInt(r[0]) * (BigInt(r[1]) ? -1n : 1n));
        return;
      }
      const t = rdI(r[0], r[1]);
      const init = BigInt(r[2]) === 1n;
      if (init && !found.has(t)) (found.add(t), askDeltas.push(t));
      if (k === "up") {
        bandHi = t;
        up = t;
        if (t >= tick + band || t >= 88_722_000) upDone = true;
      } else {
        bandLo = t;
        dn = t - 1;
        if (t <= tick - band || t <= -88_722_000) dnDone = true;
      }
    });
  }
  if (askDeltas.length) throw new Error("tick walk did not finish");
  const ticks = [...found].sort((a, b) => a - b);
  const nets = ticks.map((t) => deltas.get(t) ?? 0n);
  const pool: EkuboPool = { kind: "ekubo", id: ekuboPoolId(key), venue: "ekubo", key, token0: norm(key.token0), token1: norm(key.token1), fee: key.fee, ticks, nets, complete: false, bandLo, bandHi };
  return { pool, snap: { sqrt, liquidity, tick, idx: indexOfTick(ticks, tick) }, block };
}

// --- V2 pairs ------------------------------------------------------------------------------------

const V2_FACTORIES = [
  { venue: "jediV1" as const, factory: JEDI_V1_FACTORY, getPair: "get_pair", reserves: "get_reserves" },
  { venue: "tenK" as const, factory: TENK_FACTORY, getPair: "getPair", reserves: "getReserves" },
];

async function v2PairsFor(a: string, b: string): Promise<V2Pool[]> {
  // discovery is cached 30 minutes: it queues for budget like a pool load
  const res = await dexCalls(V2_FACTORIES.map((f) => ({ to: f.factory, entry: f.getPair, calldata: [a, b] })), "latest", { background: true });
  const found = V2_FACTORIES.map((f, i) => ({ f, pair: res[i] && BigInt(res[i]![0]) !== 0n ? norm(res[i]![0]) : null })).filter((x) => x.pair);
  if (!found.length) return [];
  const t0s = await dexCalls(found.map((x) => ({ to: x.pair!, entry: "token0", calldata: [] })), "latest", { background: true });
  return found.flatMap((x, i) => {
    const t0 = t0s[i]?.[0];
    if (!t0) return [];
    const token0 = norm(t0);
    const token1 = same(token0, a) ? norm(b) : norm(a);
    return [{ kind: "v2" as const, id: `${x.f.venue}:${x.pair}`, venue: x.f.venue, pair: x.pair!, token0, token1, feeBps: 30n }];
  });
}

/** Fresh reserves for the given V2 pools (one batch, only those older than 10 s). */
async function refreshV2(pools: V2Pool[]): Promise<void> {
  const stale = pools.filter((p) => Date.now() - (S.meta.get(p.id)?.v2At ?? 0) > V2_TTL_MS);
  if (!stale.length) return;
  const res = await dexCalls(stale.map((p) => ({ to: p.pair, entry: V2_FACTORIES.find((f) => f.venue === p.venue)!.reserves, calldata: [] })));
  stale.forEach((p, i) => {
    const r = res[i];
    if (!r) return;
    // JediSwap: (u256, u256, ts); 10KSwap: (felt, felt, ts)
    const [r0, r1] = p.venue === "jediV1" ? [BigInt(r[0]) + (BigInt(r[1]) << 128n), BigInt(r[2]) + (BigInt(r[3]) << 128n)] : [BigInt(r[0]), BigInt(r[1])];
    S.world.set(p.id, { r0, r1 } satisfies V2Snap);
    S.meta.set(p.id, { at: 0, v2At: Date.now() });
  });
}

// --- discovery -----------------------------------------------------------------------------------

async function discoverPair(a: string, b: string): Promise<string[]> {
  const k = pairKey(a, b);
  const hit = S.pairs.get(k);
  if (hit && Date.now() - hit.at < PAIR_TTL_MS) return hit.ids;
  const ids: string[] = [];
  await backfill();
  const seen = [...(S.seen.get(k)?.values() ?? [])].sort((x, y) => y.swaps - x.swaps).slice(0, POOLS_PER_PAIR);
  for (const { key } of seen) {
    const id = ekuboPoolId(key);
    if (!S.pools.has(id)) S.pools.set(id, { kind: "ekubo", id, venue: "ekubo", key, token0: key.token0, token1: key.token1, fee: key.fee, ticks: [], nets: [], complete: false });
    ids.push(id);
  }
  // Ekubo's index only for a pair with no recent trade on Ekubo (shared cache with the live planner,
  // budgeted: Ekubo's API blocked this host's IP on 2026-12-13)
  if (!seen.length && process.env.STARKPAD_DEX_EKUBO_INDEX !== "0" && budgets.ekuboApi.take(1)) {
    const keys = await ekuboPairPools(a, b, { shapes: false }).catch(() => []);
    for (const key of keys.filter((x) => BigInt(x.extension) === 0n).slice(0, POOLS_PER_PAIR)) {
      const ek: EkuboKey = { token0: norm(key.token0), token1: norm(key.token1), fee: BigInt(key.fee), tickSpacing: Number(key.tickSpacing), extension: "0x0" };
      const id = ekuboPoolId(ek);
      if (!S.pools.has(id)) S.pools.set(id, { kind: "ekubo", id, venue: "ekubo", key: ek, token0: ek.token0, token1: ek.token1, fee: ek.fee, ticks: [], nets: [], complete: false });
      ids.push(id);
    }
  } else if (!seen.length && hit) {
    ids.push(...hit.ids.filter((id) => id.startsWith("ekubo:")));
  }
  const v2 = await v2PairsFor(a, b).catch(() => [] as V2Pool[]);
  for (const p of v2) {
    if (!S.pools.has(p.id)) S.pools.set(p.id, p);
    ids.push(p.id);
  }
  S.pairs.set(k, { at: Date.now(), ids });
  return ids;
}

/** Loads (once) the Ekubo pool `id`; later calls join the same load. Loads run LOADS_AT_ONCE at a
 *  time, lowest `prio` first (the traded pair before hub legs before hub-to-hub). */
function ensureEkubo(id: string, prio: number): Promise<void> {
  if (S.world.has(id)) return Promise.resolve();
  const running = S.loading.get(id);
  if (running) {
    const q = S.queue.find((x) => x.id === id);
    if (q && prio < q.prio) (q.prio = prio), S.queue.sort((a, b) => a.prio - b.prio);
    return running;
  }
  if (Date.now() - (S.failedAt.get(id) ?? 0) < LOAD_RETRY_MS) return Promise.resolve();
  const p = S.pools.get(id) as EkuboPool | undefined;
  if (!p) return Promise.resolve();
  const job = new Promise<void>((done) => {
    S.queue.push({ id, prio, done });
    S.queue.sort((a, b) => a.prio - b.prio);
    pump();
  });
  S.loading.set(id, job);
  return job;
}

function pump(): void {
  while (S.active < LOADS_AT_ONCE && S.queue.length) {
    const { id, done } = S.queue.shift()!;
    const p = S.pools.get(id) as EkuboPool | undefined;
    if (!p) {
      S.loading.delete(id);
      done();
      continue;
    }
    S.active++;
    loadEkuboPool(p.key)
      .then(({ pool, snap, block }) => {
        S.pools.set(id, pool);
        S.world.set(id, snap);
        S.meta.set(id, { at: block });
        S.stats.loads++;
        startFollower(block);
      })
      .catch(() => {
        S.stats.loadFails++;
        S.failedAt.set(id, Date.now());
      })
      .finally(() => {
        S.active--;
        S.loading.delete(id);
        done();
        pump();
      });
  }
}

/**
 * The pools for a trade, loaded as far as `deadlineMs` allows (loads still running carry on in the
 * background and serve the next quote). Direct pair first, then each side to a hub, then hub to hub.
 */
export async function poolsFor(sell: string, buy: string, deadlineMs = 400): Promise<{ pools: DexPool[]; world: World; pending: number }> {
  S.lastUse = Date.now();
  sell = norm(sell);
  buy = norm(buy);
  const hubs = HUBS.filter((h) => h !== sell && h !== buy);
  const pairs: [string, string][] = [[sell, buy], ...hubs.flatMap((h): [string, string][] => [[sell, h], [h, buy]])];
  for (let i = 0; i < hubs.length; i++) for (let j = i + 1; j < hubs.length; j++) pairs.push([hubs[i], hubs[j]]);
  const work = (async () => {
    const lists = await Promise.all(pairs.map(([a, b]) => discoverPair(a, b).catch(() => [] as string[])));
    const ids = [...new Set(lists.flat())];
    const v2 = ids.map((id) => S.pools.get(id)).filter((p): p is V2Pool => p?.kind === "v2");
    // priority: the traded pair (0), a side to a hub (1), hub to hub (2); within a pair, Ekubo's order
    const prio = (id: string) => { const i = lists.findIndex((l) => l.includes(id)); return (i === 0 ? 0 : i <= 2 * hubs.length ? 1000 : 2000) + lists[i].indexOf(id); };
    await Promise.all([refreshV2(v2).catch(() => {}), ...ids.filter((id) => id.startsWith("ekubo:")).map((id) => ensureEkubo(id, prio(id)))]);
  })();
  // Warm path: every pair was discovered and the traded pair (or a hub leg) already has a live pool,
  // so answer from what is loaded now and let the refresh above finish in the background. Waiting
  // here would add the whole deadline whenever one pool keeps failing to load.
  const known = pairs.every(([a, b]) => S.pairs.has(pairKey(a, b)));
  const live = (a: string, b: string) => (S.pairs.get(pairKey(a, b))?.ids ?? []).some((id: string) => S.world.has(id));
  const warm = known && (live(sell, buy) || hubs.some((h) => live(sell, h) && live(h, buy)));
  if (!warm) await Promise.race([work, new Promise((ok) => setTimeout(ok, deadlineMs))]);
  else void work.catch(() => {});
  const ids = new Set(pairs.flatMap(([a, b]) => S.pairs.get(pairKey(a, b))?.ids ?? []));
  const pools = [...ids].map((id) => S.pools.get(id)).filter((p): p is DexPool => !!p && S.world.has(p.id));
  return { pools, world: new Map(S.world), pending: [...ids].filter((id) => !S.world.has(id)).length };
}

// --- the event follower --------------------------------------------------------------------------

function applyEvent(e: { block_number?: number; keys: string[]; data: string[] }): void {
  const k0 = BigInt(e.keys[0] ?? 0);
  const d = e.data;
  const key: EkuboKey = { token0: norm(d[1]), token1: norm(d[2]), fee: BigInt(d[3]), tickSpacing: Number(BigInt(d[4])), extension: norm(d[5]) };
  const id = ekuboPoolId(key);
  if (k0 === SWAPPED) noteSeen(key);
  const pool = S.pools.get(id);
  const snap = S.world.get(id) as EkuboSnap | undefined;
  const meta = S.meta.get(id);
  if (!pool || pool.kind !== "ekubo" || !snap || !meta || (e.block_number ?? Infinity) <= meta.at) return;
  S.stats.events++;
  if (k0 === SWAPPED && d.length >= 21) {
    const sqrt = BigInt(d[16]) + (BigInt(d[17]) << 128n);
    const tick = rdI(d[18], d[19]);
    const band = pool;
    S.world.set(id, { sqrt, tick, liquidity: BigInt(d[20]), idx: indexOfTick(pool.ticks, tick) });
    // the price left the band that was read: reload it around the new price
    if (band.bandLo !== undefined && (tick < band.bandLo || tick > (band.bandHi ?? tick))) dropPool(id);
  } else if (k0 === POSITION_UPDATED && d.length >= 17) {
    const lower = rdI(d[7], d[8]), upper = rdI(d[9], d[10]);
    const delta = BigInt(d[11]) * (BigInt(d[12]) ? -1n : 1n);
    if (delta === 0n) return;
    const band = pool;
    const inBand = (t: number) => band.bandLo === undefined || (t >= band.bandLo && t <= (band.bandHi ?? t));
    const ticks = pool.ticks.slice(), nets = pool.nets.slice();
    const add = (t: number, v: bigint) => {
      if (!inBand(t)) return;
      const i = ticks.indexOf(t);
      if (i >= 0) nets[i] += v;
      else {
        const at = indexOfTick(ticks, t);
        ticks.splice(at, 0, t);
        nets.splice(at, 0, v);
      }
    };
    add(lower, delta);
    add(upper, -delta);
    S.pools.set(id, { ...pool, ticks, nets });
    const active = lower <= snap.tick && snap.tick < upper;
    S.world.set(id, { ...snap, liquidity: active ? snap.liquidity + delta : snap.liquidity, idx: indexOfTick(ticks, snap.tick) });
  }
}

function noteSeen(key: EkuboKey) {
  if (BigInt(key.extension) !== 0n) return; // extension pools are never quoted locally
  const pk = pairKey(key.token0, key.token1);
  let m = S.seen.get(pk);
  if (!m) S.seen.set(pk, (m = new Map()));
  const id = ekuboPoolId(key);
  const x = m.get(id);
  if (x) x.swaps++;
  else m.set(id, { key, swaps: 1 });
}

type RawEvent = { block_number?: number; keys: string[]; data: string[] };
const eventsFilter = (from: number, to: number, keys: bigint[], token?: string) => ({
  filter: { from_block: { block_number: from }, to_block: { block_number: to }, address: EKUBO.core, keys: [keys.map((x) => "0x" + x.toString(16))], chunk_size: 1000, ...(token ? { continuation_token: token } : {}) },
});

/** Learns which Ekubo pools trade from the last BACKFILL_BLOCKS of Swapped events (once per process). */
function backfill(): Promise<void> {
  S.backfill ??= (async () => {
    try {
      const head = await latestBlock({ background: true });
      let token: string | undefined;
      let pages = 0;
      do {
        const r = await dexRpc<{ events: RawEvent[]; continuation_token?: string }>("starknet_getEvents", eventsFilter(Math.max(0, head - BACKFILL_BLOCKS), head, [SWAPPED], token), { background: true });
        for (const e of r.events) {
          const d = e.data;
          if (d.length >= 21) noteSeen({ token0: norm(d[1]), token1: norm(d[2]), fee: BigInt(d[3]), tickSpacing: Number(BigInt(d[4])), extension: norm(d[5]) });
        }
        token = r.continuation_token;
        pages++;
      } while (token && pages < 60);
    } catch {
      S.backfill = null; // try again on the next quote
    }
  })();
  return S.backfill ?? Promise.resolve();
}

function dropPool(id: string) {
  S.world.delete(id);
  S.meta.delete(id);
}

function startFollower(fromBlock: number) {
  if (S.follow.running) return;
  S.follow.running = true;
  S.follow.last = fromBlock;
  const tick = async () => {
    S.follow.timer = null;
    if (Date.now() - S.lastUse > IDLE_MS) {
      // nobody quoting: stop, and forget Ekubo states (they would go stale unwatched)
      S.follow.running = false;
      for (const id of [...S.world.keys()]) if (id.startsWith("ekubo:")) dropPool(id);
      return;
    }
    try {
      if (budgets.rpc.left() > 5 && !dexPaused()) {
        let token: string | undefined;
        let pages = 0;
        const head = await latestBlock();
        if (head > S.follow.last) {
          do {
            const r = await dexRpc<{ events: RawEvent[]; continuation_token?: string }>("starknet_getEvents", eventsFilter(S.follow.last + 1, head, [SWAPPED, POSITION_UPDATED], token));
            for (const e of r.events) applyEvent(e);
            token = r.continuation_token;
            pages++;
          } while (token && pages < 4);
          if (token) {
            // too far behind to replay: reload every pool lazily instead
            S.stats.resets++;
            for (const id of [...S.world.keys()]) if (id.startsWith("ekubo:")) dropPool(id);
          }
          S.follow.last = head;
        }
        S.follow.errors = 0;
      }
    } catch {
      S.follow.errors++;
      if (S.follow.errors > 20) {
        // a long outage: the states may have missed events
        S.stats.resets++;
        for (const id of [...S.world.keys()]) if (id.startsWith("ekubo:")) dropPool(id);
        S.follow.errors = 0;
      }
    }
    S.follow.timer = setTimeout(tick, FOLLOW_MS);
    (S.follow.timer as { unref?: () => void }).unref?.();
  };
  S.follow.timer = setTimeout(tick, FOLLOW_MS);
  (S.follow.timer as { unref?: () => void }).unref?.();
}

/** Stops the follower (scripts, tests). */
export function stopGraph(): void {
  if (S.follow.timer) clearTimeout(S.follow.timer);
  S.follow.timer = null;
  S.follow.running = false;
}

export const graphStats = () => ({ pairsSeen: S.seen.size, pools: S.pools.size, live: S.world.size, loading: S.loading.size, queued: S.queue.length, follower: { running: S.follow.running, block: S.follow.last }, ...S.stats, budgets: Object.values(budgets).map((b) => b.stats()) });

export type { Snap };
